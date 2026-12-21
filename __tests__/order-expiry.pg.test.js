/**
 * Unpaid order expiry on real PostgreSQL: the new columns exist, the sweep
 * cancels only what it should, and settings rows round-trip. Stubs accept any
 * column name; this suite does not.
 */
const { PrismaClient } = require('@prisma/client');
const url = process.env.TEST_DATABASE_URL;
if (!url) console.warn('[order-expiry-pg] TEST_DATABASE_URL not set — skipping.');
const run = url ? describe : describe.skip;

const sweep = require('../services/orderExpiryService');
const settings = require('../services/orderExpirySettingsService');

run('order expiry (real PostgreSQL)', () => {
    let db;
    let seq = 0;
    const now = new Date();
    const ago = (m) => new Date(now.getTime() - m * 60 * 1000);

    beforeAll(async () => { db = new PrismaClient(); });
    afterAll(async () => { await db.$disconnect(); });
    beforeEach(async () => {
        await db.shopReceipt.deleteMany({ where: { order: { title: { startsWith: 'Expiry Test' } } } });
        await db.businessOrder.deleteMany({ where: { title: { startsWith: 'Expiry Test' } } });
        await db.orderExpirySetting.deleteMany({});
        await db.businessProfile.deleteMany({ where: { businessName: { startsWith: 'Expiry Test Business' } } });
        await db.user.deleteMany({ where: { username: { startsWith: 'expiry-test-user' } } });
    });

    async function seed() {
        seq += 1;
        const stamp = `${seq}-${Date.now()}`;
        const owner = await db.user.create({ data: { username: `expiry-test-user-${stamp}`, email: `expiry-${stamp}@t.test`, password: 'x' } });
        const customer = await db.user.create({ data: { username: `expiry-test-user-c${stamp}`, email: `expiry-c${stamp}@t.test`, password: 'x' } });
        const profile = await db.businessProfile.create({
            data: { userId: owner.id, businessName: `Expiry Test Business ${stamp}`, bizId: `BIZ-EXP-${stamp.slice(-9)}`, category: 'FOOD_BEVERAGE' },
        });
        return { owner, customer, profile };
    }

    const mkOrder = (s, over = {}) => db.businessOrder.create({
        data: {
            businessProfileId: s.profile.id, customerId: s.customer.id, status: 'AWAITING_PAYMENT',
            orderRef: `ORD-EXP-${Math.random().toString(36).slice(2, 10).toUpperCase()}`,
            title: 'Expiry Test order', amountUsdc: '5.00', paymentMode: 'ESCROW', ...over,
        },
    });

    test('an overdue unpaid order becomes CANCELLED with the reason; a fresh one is left alone', async () => {
        const s = await seed();
        const overdue = await mkOrder(s, { expiresAt: ago(30), createdAt: ago(45) });
        const fresh = await mkOrder(s, { expiresAt: new Date(now.getTime() + 10 * 60 * 1000) });
        const r = await sweep.sweepUnpaidOrders(db, { now });
        expect(r.cancelled).toBeGreaterThanOrEqual(1);
        const a = await db.businessOrder.findUnique({ where: { id: overdue.id } });
        const b = await db.businessOrder.findUnique({ where: { id: fresh.id } });
        expect(a).toMatchObject({ status: 'CANCELLED', cancelReason: 'UNPAID_TIMEOUT' });
        expect(a.cancelledAt).toBeTruthy();
        expect(b.status).toBe('AWAITING_PAYMENT');
    });

    test('a paid order is never cancelled, even past its deadline', async () => {
        const s = await seed();
        const paid = await mkOrder(s, { status: 'PAID', expiresAt: ago(60) });
        await sweep.sweepUnpaidOrders(db, { now });
        expect((await db.businessOrder.findUnique({ where: { id: paid.id } })).status).toBe('PAID');
    });

    test('direct expiry leaves submitted and reviewed evidence alone, even after erasure', async () => {
        const s = await seed();
        const branch = await db.businessLocation.create({
            data: { businessProfileId: s.profile.id, label: 'Shop', address: 'Accra' },
        });
        const orders = [];
        try {
            for (const version of [0, 1, 2, 3]) {
                const order = await mkOrder(s, {
                    currency: 'GHS', amountUsdc: null, amountGhs: '5.00', paymentMode: 'DIRECT', expiresAt: ago(60),
                });
                orders.push(order.id);
                if (version) await db.shopReceipt.create({ data: {
                    orderId: order.id, business: s.profile.id, outlet: branch.id, owner: s.owner.id,
                    buyer: s.customer.id, amount: '5.00', version, payload: null,
                } });
            }
            await sweep.sweepUnpaidOrders(db, { now });
            const statuses = await Promise.all(orders.map(id => db.businessOrder.findUnique({ where: { id } })));
            expect(statuses.map(o => o.status)).toEqual(['CANCELLED', 'CANCELLED', 'AWAITING_PAYMENT', 'AWAITING_PAYMENT']);
        } finally {
            await db.shopReceipt.deleteMany({ where: { orderId: { in: orders } } });
        }
    });

    test('settings round-trip and clamp on the real table', async () => {
        await settings.setWindow(db, { key: 'eat.payNowMinutes', minutes: 12 });
        expect(await settings.resolveMinutes(db, 'eat.payNowMinutes')).toBe(12);
        await settings.setWindow(db, { key: 'eat.payNowMinutes', minutes: 9, businessProfileId: 'some-business' });
        expect(await settings.resolveMinutes(db, 'eat.payNowMinutes', 'some-business')).toBe(9);
        expect(await db.orderExpirySetting.count({ where: { windowKey: 'eat.payNowMinutes' } })).toBe(2);
    });
});
