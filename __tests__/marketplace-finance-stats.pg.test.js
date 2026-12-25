/**
 * The business's finance figures on real PostgreSQL. They asked for columns
 * that do not exist, so every call failed; stubs did not notice.
 */
const { PrismaClient } = require('@prisma/client');
const { seedUser, seedBusiness } = require('./helpers/factories');

const url = process.env.TEST_DATABASE_URL;
const run = url ? describe : describe.skip;

run('marketplace finance figures (real PostgreSQL)', () => {
    let db; let ctrl; let shop; let customer;
    const made = { users: [], businesses: [] };

    beforeAll(async () => {
        db = new PrismaClient();
        ctrl = require('../controllers/marketplaceFinanceController');
        const seeded = await seedBusiness(db, { owner: { availableBalance: 0 } });
        shop = { owner: seeded.owner, id: seeded.biz.id };
        customer = await seedUser(db, { availableBalance: 0 });
        made.users.push(shop.owner.id, customer.id);
        made.businesses.push(shop.id);
    });
    afterAll(async () => {
        const mine = { businessProfileId: { in: made.businesses } };
        await db.businessOrder.deleteMany({ where: mine });
        await db.businessInvoice.deleteMany({ where: mine });
        await db.smartEscrow.deleteMany({ where: { ticket: mine } });
        await db.ticket.deleteMany({ where: mine });
        await db.businessProfile.deleteMany({ where: { id: { in: made.businesses } } });
        await db.user.deleteMany({ where: { id: { in: made.users } } });
        await db.$disconnect();
    });

    const ask = async (handler, userId) => {
        const out = { status: 200 };
        const res = { status(c) { out.status = c; return this; }, json(b) { out.body = JSON.parse(JSON.stringify(b)); return this; } };
        await ctrl[handler]({ user: { id: userId }, app: { get: () => db } }, res);
        return out;
    };
    let n = 0;
    const order = (status, over) => {
        n += 1;
        return db.businessOrder.create({
            data: { businessProfileId: shop.id, customerId: customer.id, status, orderRef: `FIN-${Date.now()}-${n}`, title: 'Thing', ...over },
        });
    };
    const invoice = (status, over) => {
        n += 1;
        return db.businessInvoice.create({
            data: { businessProfileId: shop.id, customerId: customer.id, status, invoiceRef: `FIN-I-${Date.now()}-${n}`, subtotalUsdc: 0, billTotalUsdc: 0, ...over },
        });
    };
    const held = async (status, over) => {
        const ticket = await db.ticket.create({
            data: { creatorId: customer.id, counterpartyId: shop.owner.id, name: 'Order', type: 'ESCROW', targetAmount: 1, targetCurrency: 'GHS', businessProfileId: shop.id },
        });
        return db.smartEscrow.create({ data: { ticketId: ticket.id, payerId: customer.id, payeeId: shop.owner.id, status, ...over } });
    };

    test('a new business has real zeros', async () => {
        const { status, body } = await ask('getStats', shop.owner.id);
        expect(status).toBe(200);
        expect(body.stats).toEqual({
            currency: 'GHS', heldGhs: '0.00', releasedGhs: '0.00', refundedGhs: '0.00',
            totalOrders: 0, completedOrders: 0, completedOrdersGhs: '0.00', totalInvoices: 0, paidInvoices: 0, paidInvoicesGhs: '0.00',
        });
    });

    test('counts every order, adds only cedis, exactly', async () => {
        await order('COMPLETED', { currency: 'GHS', amountGhs: '10.10' });
        await order('DELIVERED', { currency: 'GHS', amountGhs: '20.25' });
        await order('AWAITING_PAYMENT', { currency: 'GHS', amountGhs: '99.00' });
        await order('COMPLETED', { amountUsdc: '7.5' });
        await invoice('PAID', { currency: 'GHS', billTotalGhs: '45.05' });
        await invoice('SENT', { currency: 'GHS', billTotalGhs: '5.00' });
        await held('FUNDED', { currency: 'GHS', amountGhs: '30.00', feeGhs: '0.15', amountUsdc: null, feeUsdc: null });
        await held('REFUNDED', { currency: 'GHS', amountGhs: '4.00', feeGhs: '0.02', amountUsdc: null, feeUsdc: null });
        await held('SETTLED', { amountUsdc: '3.00' });

        const { body } = await ask('getStats', shop.owner.id);
        expect(body.stats).toEqual({
            currency: 'GHS', heldGhs: '30.00', releasedGhs: '0.00', refundedGhs: '4.00',
            totalOrders: 4, completedOrders: 3, completedOrdersGhs: '30.35', totalInvoices: 2, paidInvoices: 1, paidInvoicesGhs: '45.05',
        });

        const list = await ask('getTransactions', shop.owner.id);
        expect(list.status).toBe(200);
        expect(list.body.transactions.map((t) => t.amountGhs).sort()).toEqual(['30.00', '4.00', null].sort());
        expect(JSON.stringify(list.body)).not.toMatch(/usdc/i);
    });

    test('someone without a business gets none', async () => {
        expect((await ask('getStats', customer.id)).status).toBe(404);
        expect((await ask('getTransactions', customer.id)).status).toBe(404);
    });
});
