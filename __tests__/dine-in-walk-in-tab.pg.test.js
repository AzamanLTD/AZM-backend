/**
 * A walk-in at a restaurant, on real PostgreSQL, through the real routers.
 *
 * A walk-in is a guest without the Azaman app. Their tab belongs to no
 * customer account (DineInTab.customerId NULL) and is labelled with what staff
 * call them, or with the table. The business portal used to open these tabs
 * for a made-up "guest-walkin" user, which only worked if that account existed,
 * and which would then have owned every walk-in's tab.
 *
 * WHAT THIS PROVES
 *   • the whole service of a walk-in works with no customer: the tab is opened,
 *     food is added in cedis, the kitchen gets tickets tied to the tab line by
 *     line, and the tab is settled in cash in cedis through the existing
 *     dine-in cash close, with one native-GHS income row;
 *   • the kitchen and the tab agree: a ticket carries the tab's table, sends
 *     only the tab's own lines, never more of a line than the tab has, and
 *     nothing once the tab is settled;
 *   • a walk-in tab reaches nobody: no invoice, order or review exists for it,
 *     no account can pay it, ask for its bill or read it, it is in no one's tab
 *     list, and it is not a guest record;
 *   • nothing needs a "guest-walkin" account any more.
 */
const request = require('supertest');
const express = require('express');

jest.mock('../middleware/authMiddleware', () => ({
    protect: (req, _res, next) => { req.user = global.__WALK_IN_USER__; next(); },
    adminOnly: (_req, _res, next) => next(),
}));
jest.mock('../middleware/banGuardMiddleware', () => {
    const actual = jest.requireActual('../middleware/banGuardMiddleware');
    return { ...actual, protectActive: (_req, _res, next) => next() };
});
// Paying needs KYC and a second factor. Both are let through here so that the
// refusal a customer gets is the tab's own, not the gate's.
jest.mock('../middleware/requireKyc', () => ({ requireKyc: () => (_req, _res, next) => next() }));
jest.mock('../middleware/require2FA', () => ({ require2FA: () => (_req, _res, next) => next() }));

const { PrismaClient } = require('@prisma/client');
const dineInRoutes = require('../routes/dineInRoutes');
const businessOSRoutes = require('../routes/businessOSRoutes');
const businessOSPosRoutes = require('../routes/businessOSPosRoutes');
const priceService = require('../services/businessPriceService');
const reviewService = require('../services/businessReviewService');

const url = process.env.TEST_DATABASE_URL;
if (!url) console.warn('[dine-in-walk-in-tab] TEST_DATABASE_URL not set — skipping.');
const run = url ? describe : describe.skip;

run('walk-in dine-in tab (real PostgreSQL)', () => {
    let db;
    let app;
    let seq = 0;

    const NAME = 'WalkInTab Test';
    const USER = 'walkintab-user';

    const asUser = (user) => { global.__WALK_IN_USER__ = user ? { id: user.id } : null; };

    beforeAll(() => {
        db = new PrismaClient();
        app = express();
        app.use(express.json());
        app.set('prisma', db);
        app.set('logger', { error: () => {}, warn: () => {} });
        // Mirror src/routes/index.js: dine-in, then the POS router before the
        // main Business OS router.
        app.use('/api/dine-in', dineInRoutes);
        app.use('/api/business-os', businessOSPosRoutes);
        app.use('/api/business-os', businessOSRoutes);
    });
    afterAll(async () => { await db.$disconnect(); });

    async function cleanup() {
        global.__WALK_IN_USER__ = null;
        const profiles = await db.businessProfile.findMany({
            where: { businessName: { startsWith: NAME } }, select: { id: true },
        });
        const ids = profiles.map((p) => p.id);
        if (ids.length) {
            // Tickets and tab lines point at products and staff: they go first.
            await db.kitchenOrder.deleteMany({ where: { businessProfileId: { in: ids } } });
            await db.dineInTab.deleteMany({ where: { businessProfileId: { in: ids } } });
            await db.businessReview.deleteMany({ where: { businessProfileId: { in: ids } } });
            await db.businessInvoice.deleteMany({ where: { businessProfileId: { in: ids } } });
            await db.businessOrder.deleteMany({ where: { businessProfileId: { in: ids } } });
            await db.businessLedgerEntry.deleteMany({ where: { businessProfileId: { in: ids } } });
            await db.businessTable.deleteMany({ where: { location: { businessProfileId: { in: ids } } } });
            await db.businessLocation.deleteMany({ where: { businessProfileId: { in: ids } } });
            await db.businessProduct.deleteMany({ where: { businessProfileId: { in: ids } } });
        }
        await db.businessProfile.deleteMany({ where: { businessName: { startsWith: NAME } } });
        await db.user.deleteMany({ where: { username: { startsWith: USER } } });
    }

    beforeEach(cleanup);
    afterAll(cleanup);

    async function seedUser(role) {
        seq += 1;
        const stamp = `${Date.now()}-${seq}`;
        return db.user.create({
            data: {
                username: `${USER}-${role}${stamp}`,
                email: `walkintab-${role}${stamp}@t.test`,
                password: 'x',
                azamanId: `AZM-${String(700000000 + (Date.now() % 100000000) + seq).slice(-9)}`,
            },
        });
    }

    async function seedRestaurant() {
        seq += 1;
        const owner = await seedUser('o');
        const profile = await db.businessProfile.create({
            data: {
                userId: owner.id,
                businessName: `${NAME} ${Date.now()}-${seq}`,
                bizId: `BIZ-WIT-${seq}-${String(Date.now()).slice(-6)}`,
                category: 'FOOD_BEVERAGE',
                kybStatus: 'VERIFIED',
                isVerified: true,
            },
        });
        const location = await db.businessLocation.create({
            data: { businessProfileId: profile.id, label: 'Osu', address: 'Accra', latitude: 5.55, longitude: -0.18 },
        });
        const table = await db.businessTable.create({ data: { locationId: location.id, label: 'T7' } });
        const otherTable = await db.businessTable.create({ data: { locationId: location.id, label: 'T8' } });
        const product = async (name, priceGhs) => {
            seq += 1;
            const row = await db.businessProduct.create({
                data: {
                    businessProfileId: profile.id,
                    name,
                    // Never the tab's price: a cedi tab prices from the confirmed
                    // GHS price only.
                    priceUsdc: '999',
                    slug: `walkintab-${Date.now()}-${seq}`,
                },
            });
            await db.$transaction((tx) => priceService.setPrice(tx, {
                businessProductId: row.id, amountGhs: priceGhs, confirmedByType: 'BUSINESS', confirmedById: String(owner.id),
            }));
            return row;
        };
        const waakye = await product('Waakye', '12.35');
        const kelewele = await product('Kelewele', '0.10');
        return { owner, profile, location, table, otherTable, waakye, kelewele };
    }

    const openTab = (body) => request(app).post('/api/dine-in/tabs').send(body);
    const addItem = (tabId, body) => request(app).post(`/api/dine-in/tabs/${tabId}/items`).send(body);
    const sendTicket = (body) => request(app).post('/api/business-os/restaurant/kds').send(body);
    const cashClose = (body) => request(app).post('/api/business-os/pos/cash-close-tab').send(body);

    const tabRow = async (tabId) => (await db.$queryRawUnsafe(
        `SELECT "customerId", "guestLabel", "status", "currency", "paymentMethod", "invoiceId",
                "grandTotalGhs"::text AS ghs, "grandTotalUsdc"::text AS usdc
           FROM "DineInTab" WHERE id = $1`, tabId))[0];

    /** A walk-in seated at T7, served two lines and settled in cash. */
    async function settledWalkIn(r) {
        asUser(r.owner);
        const opened = await openTab({ walkIn: true, currency: 'GHS', locationId: r.location.id, tableId: r.table.id });
        expect(opened.status).toBe(201);
        const tabId = opened.body.id;
        expect((await addItem(tabId, { productId: r.waakye.id, quantity: 2 })).status).toBe(200);
        expect((await addItem(tabId, { productId: r.kelewele.id, quantity: 3 })).status).toBe(200);
        expect((await sendTicket({ dineInTabId: tabId })).status).toBe(201);
        const closed = await cashClose({ tabId, currency: 'GHS', cashReceived: '30', idempotencyKey: `walkin-${tabId}` });
        expect(closed.status).toBe(200);
        return tabId;
    }

    // ── the service of a walk-in, end to end ─────────────────────────────────
    test('a walk-in tab is opened, ordered on, ticketed and settled in cash in cedis with no customer', async () => {
        const r = await seedRestaurant();
        asUser(r.owner);

        const opened = await openTab({ walkIn: true, currency: 'GHS', locationId: r.location.id, tableId: r.table.id });
        expect(opened.status).toBe(201);
        expect(opened.body).toMatchObject({ customerId: null, guestLabel: 'T7', status: 'OPEN', currency: 'GHS', tableId: r.table.id });
        const tabId = opened.body.id;
        expect(await tabRow(tabId)).toMatchObject({ customerId: null, guestLabel: 'T7', status: 'OPEN' });

        // Ordered on: cedi lines from the confirmed GHS prices, added by staff.
        const waakyeLine = await addItem(tabId, { productId: r.waakye.id, quantity: 2 });
        expect(waakyeLine.status).toBe(200);
        expect(Number(waakyeLine.body.lineTotalGhs)).toBe(24.7);
        expect(waakyeLine.body.addedBy).toBe(r.owner.id);

        // Ticketed: with no lines named, every unsent line goes, and the ticket
        // is the tab's: same table, same location, the tab line's own name.
        const first = await sendTicket({ dineInTabId: tabId, serverName: 'Kofi' });
        expect(first.status).toBe(201);
        expect(first.body.order).toMatchObject({
            dineInTabId: tabId,
            locationId: r.location.id,
            tableNumber: 'T7',
            ticketNumber: 1,
            dineInTab: { id: tabId, guestLabel: 'T7', customer: null, table: { id: r.table.id, label: 'T7' } },
        });
        expect(first.body.order.items).toEqual([
            expect.objectContaining({ dineInTabItemId: waakyeLine.body.id, productId: r.waakye.id, name: 'Waakye', quantity: 2, status: 'NEW' }),
        ]);

        // Nothing is sent twice.
        const again = await sendTicket({ dineInTabId: tabId });
        expect(again.status).toBe(409);
        expect(again.body.code).toBe('NOTHING_TO_SEND');

        // A second line, sent in two parts. Never more than the tab has.
        const keleweleLine = await addItem(tabId, { productId: r.kelewele.id, quantity: 3 });
        expect(keleweleLine.status).toBe(200);
        const part = await sendTicket({ dineInTabId: tabId, items: [{ tabItemId: keleweleLine.body.id, quantity: 1, station: 'FRY', modifiers: ['extra pepper'] }] });
        expect(part.status).toBe(201);
        expect(part.body.order.items).toEqual([
            expect.objectContaining({ dineInTabItemId: keleweleLine.body.id, quantity: 1, station: 'FRY', modifiers: ['extra pepper'] }),
        ]);

        const tooMany = await sendTicket({ dineInTabId: tabId, items: [{ tabItemId: keleweleLine.body.id, quantity: 3 }] });
        expect(tooMany.status).toBe(409);
        expect(tooMany.body.code).toBe('TAB_ITEM_ALREADY_SENT');

        const wrongTable = await sendTicket({ dineInTabId: tabId, tableNumber: 'T8' });
        expect(wrongTable.status).toBe(409);
        expect(wrongTable.body.code).toBe('TAB_TABLE_MISMATCH');

        const notOnTab = await sendTicket({ dineInTabId: tabId, items: [{ tabItemId: 'not-a-line-of-this-tab' }] });
        expect(notOnTab.status).toBe(409);
        expect(notOnTab.body.code).toBe('TAB_ITEM_NOT_ON_TAB');

        const product = await sendTicket({ dineInTabId: tabId, items: [{ productId: r.kelewele.id, quantity: 1 }] });
        expect(product.status).toBe(400);
        expect(product.body.code).toBe('INVALID_INPUT');

        const rest = await sendTicket({ dineInTabId: tabId, tableNumber: 't7' });
        expect(rest.status).toBe(201);
        expect(rest.body.order.items).toEqual([expect.objectContaining({ dineInTabItemId: keleweleLine.body.id, quantity: 2 })]);

        // The kitchen board and the tab read the same tickets.
        const board = await request(app).get('/api/business-os/restaurant/kds');
        expect(board.status).toBe(200);
        const tabTickets = board.body.board.allOrders.filter((o) => o.dineInTabId === tabId);
        expect(tabTickets).toHaveLength(3);
        for (const ticket of tabTickets) expect(ticket.dineInTab).toMatchObject({ id: tabId, guestLabel: 'T7', customer: null });

        const read = await request(app).get(`/api/dine-in/tabs/${tabId}`);
        expect(read.status).toBe(200);
        expect(read.body.tab).toMatchObject({ customerId: null, customer: null, guestLabel: 'T7' });
        expect(read.body.tab.kitchenOrders.map((k) => k.items.reduce((n, i) => n + i.quantity, 0))).toEqual([2, 1, 2]);

        // A walk-in is not finalized for a wallet payment nobody can make.
        const finalize = await request(app).post(`/api/dine-in/tabs/${tabId}/finalize`).send({});
        expect(finalize.status).toBe(409);
        expect(finalize.body.code).toBe('WALK_IN_CASH_ONLY');
        expect((await tabRow(tabId)).status).toBe('OPEN');

        // Settled in cash, in cedis, through the existing dine-in cash close.
        // 2 x 12.35 + 3 x 0.10 = 25.00; 30.00 given, 5.00 change.
        const closed = await cashClose({ tabId, currency: 'GHS', cashReceived: '30', idempotencyKey: `walkin-close-${tabId}` });
        expect(closed.status).toBe(200);
        expect(closed.body).toMatchObject({ success: true, currency: 'GHS', subtotal: 25, grandTotal: 25, change: 5 });
        expect(await tabRow(tabId)).toMatchObject({
            customerId: null, status: 'PAID', currency: 'GHS', paymentMethod: 'CASH', invoiceId: null, ghs: '25.00', usdc: '0.00000000',
        });
        const ledger = await db.$queryRawUnsafe(
            `SELECT "type"::text AS type, "currency", "amount"::text AS amount, ("amountGhs" = 25.00) AS "ghsIs25",
                    "sourceType", "sourceId"
               FROM "BusinessLedgerEntry" WHERE "businessProfileId" = $1`, r.profile.id);
        expect(ledger).toEqual([{ type: 'INCOME', currency: 'GHS', amount: null, ghsIs25: true, sourceType: 'DINE_IN_CASH', sourceId: tabId }]);

        // A settled tab sends nothing more to the kitchen.
        const late = await sendTicket({ dineInTabId: tabId });
        expect(late.status).toBe(409);
        expect(late.body.code).toBe('TAB_NOT_OPEN');

        // A paid tab cannot be marked defaulted: its income stays with a
        // paid tab.
        const cancel = await request(app).post(`/api/dine-in/tabs/${tabId}/default`).send({ reason: 'walked out' });
        expect(cancel.status).toBe(400);
        expect(cancel.body.message).toBe('Cannot cancel a tab that has been paid.');
        expect((await tabRow(tabId)).status).toBe('PAID');

        // A paid bill is over: T7 is free for the next party at once, and says
        // that it still has to be cleaned until somebody sits down.
        const paidTable = await db.businessTable.findUnique({ where: { id: r.table.id } });
        expect(paidTable.needsCleaningAt).not.toBeNull();
        const next = await openTab({ walkIn: true, guestLabel: 'Esi', currency: 'GHS', locationId: r.location.id, tableId: r.table.id });
        expect(next.status).toBe(201);
        // Now an open bill stands on it, and nobody else is seated there.
        const third = await openTab({ walkIn: true, guestLabel: 'Yaw', currency: 'GHS', locationId: r.location.id, tableId: r.table.id });
        expect(third.status).toBe(409);
        expect(third.body.code).toBe('TABLE_NOT_CLEARED');
    });

    // ── nobody's purchase ────────────────────────────────────────────────────
    test('a settled walk-in tab unlocks no review and is in nobody\'s history, list or guest record', async () => {
        const r = await seedRestaurant();
        const customer = await seedUser('c');

        // A real Azaman customer at the next table, for contrast.
        asUser(r.owner);
        const customerTab = await openTab({ customerAzamanId: customer.azamanId, locationId: r.location.id, tableId: r.otherTable.id });
        expect(customerTab.status).toBe(201);

        const tabId = await settledWalkIn(r);

        // A review is unlocked only by a paid invoice or a completed order
        // naming the reviewer. Nothing of either kind was created, and the tab
        // itself is neither: offering its id as one unlocks nothing.
        expect(await db.businessInvoice.count({ where: { businessProfileId: r.profile.id } })).toBe(0);
        expect(await db.businessOrder.count({ where: { businessProfileId: r.profile.id } })).toBe(0);
        expect((await db.dineInTab.findUnique({ where: { id: tabId } })).invoiceId).toBeNull();
        for (const reviewerId of [r.owner.id, customer.id]) {
            await expect(reviewService.createReview(db, {
                businessProfileId: r.profile.id, reviewerId, rating: 5, sourceType: 'INVOICE', invoiceId: tabId,
            })).rejects.toThrow('Invoice not found.');
            await expect(reviewService.createReview(db, {
                businessProfileId: r.profile.id, reviewerId, rating: 5, sourceType: 'ORDER', orderId: tabId,
            })).rejects.toThrow('Order not found.');
        }
        expect(await db.businessReview.count({ where: { businessProfileId: r.profile.id } })).toBe(0);

        // In nobody's tab list: not the customer's, not the staff member's who
        // served it.
        for (const user of [customer, r.owner]) {
            asUser(user);
            for (const set of ['active', 'closed']) {
                const mine = await request(app).get(`/api/dine-in/my-tabs?set=${set}`);
                expect(mine.status).toBe(200);
                expect(mine.body.tabs.map((t) => t.id)).not.toContain(tabId);
            }
        }
        expect(await db.dineInTab.count({ where: { customerId: r.owner.id } })).toBe(0);
        expect(await db.dineInTab.count({ where: { customerId: customer.id } })).toBe(1);

        // No account can read it, ask for its bill, or pay it.
        asUser(customer);
        const read = await request(app).get(`/api/dine-in/tabs/${tabId}`);
        expect(read.status).toBe(400);
        expect(read.body.message).toBe('Not authorized to view this tab.');
        expect((await request(app).post(`/api/dine-in/tabs/${tabId}/request-bill`).send({})).status).toBe(404);
        const pay = await request(app).post(`/api/dine-in/tabs/${tabId}/pay`).send({});
        expect(pay.status).toBe(400);
        expect(pay.body.code).toBe('WALK_IN_CASH_ONLY');
        expect(await db.businessInvoice.count({ where: { businessProfileId: r.profile.id } })).toBe(0);

        // Not a guest record: the business's guests are its Azaman customers.
        asUser(r.owner);
        const guests = await request(app).get('/api/dine-in/guests');
        expect(guests.status).toBe(200);
        expect(guests.body.guests).toEqual([{ id: customer.id, username: customer.username, displayName: null, azamanId: customer.azamanId }]);
    });

    // ── how a walk-in tab is opened ──────────────────────────────────────────
    test('a walk-in is labelled by name or by table, needs one of them, and takes a table only once', async () => {
        const r = await seedRestaurant();
        asUser(r.owner);

        const named = await openTab({ walkIn: true, guestLabel: '  Ama   and  Kojo ', currency: 'GHS' });
        expect(named.status).toBe(201);
        expect(named.body).toMatchObject({ customerId: null, guestLabel: 'Ama and Kojo', tableId: null });

        const unlabelled = await openTab({ walkIn: true });
        expect(unlabelled.status).toBe(400);
        expect(unlabelled.body.code).toBe('WALK_IN_LABEL_REQUIRED');

        const both = await openTab({ walkIn: true, customerAzamanId: (await seedUser('x')).azamanId });
        expect(both.status).toBe(400);
        expect(both.body.code).toBe('WALK_IN_WITH_CUSTOMER');

        // The portal's old placeholder AZM-ID opens a walk-in; no account of
        // that name is looked up or needed.
        // It is a cedi tab even though the portal names no currency.
        const legacy = await openTab({ customerAzamanId: 'guest-walkin', locationId: r.location.id, tableId: r.table.id });
        expect(legacy.status).toBe(201);
        expect(legacy.body).toMatchObject({ customerId: null, guestLabel: 'T7', currency: 'GHS' });

        const usdc = await openTab({ walkIn: true, guestLabel: 'Yaw', currency: 'USDC' });
        expect(usdc.status).toBe(400);
        expect(usdc.body.code).toBe('WALK_IN_GHS_ONLY');

        const sameTable = await openTab({ walkIn: true, guestLabel: 'Esi', locationId: r.location.id, tableId: r.table.id });
        expect(sameTable.status).toBe(409);
        expect(sameTable.body.code).toBe('TABLE_NOT_CLEARED');

        // The portal's current call names no table and no guest: the tab is
        // called "Walk-in" rather than refused.
        const bare = await openTab({ customerAzamanId: 'guest-walkin' });
        expect(bare.status).toBe(201);
        expect(bare.body).toMatchObject({ customerId: null, guestLabel: 'Walk-in', tableId: null, currency: 'GHS' });

        expect(await db.user.count({ where: { OR: [{ azamanId: 'guest-walkin' }, { email: 'guest-walkin@azaman.azm' }] } })).toBe(0);
    });

    test('the table floor shows a walk-in tab by its label, with its total in cedis', async () => {
        const r = await seedRestaurant();
        asUser(r.owner);
        const opened = await openTab({ walkIn: true, guestLabel: 'Ama', currency: 'GHS', locationId: r.location.id, tableId: r.table.id });
        await addItem(opened.body.id, { productId: r.waakye.id, quantity: 2 });
        await addItem(opened.body.id, { productId: r.kelewele.id, quantity: 3 });

        const floor = await request(app).get('/api/business-os/restaurant/tables');
        const t7 = floor.body.tables.find((t) => t.id === r.table.id);
        // 2 x 12.35 + 3 x 0.10, not the zeroed USDC columns.
        expect(t7.currentTab).toMatchObject({ customerName: 'Ama', walkIn: true, currency: 'GHS', itemCount: 2, totalAmount: 25 });
    });

    test('seating a table opens a walk-in tab without any shared guest account', async () => {
        const r = await seedRestaurant();
        asUser(r.owner);
        expect(await db.user.count({ where: { email: 'guest-walkin@azaman.azm' } })).toBe(0);

        const seated = await request(app).patch(`/api/business-os/restaurant/tables/${r.otherTable.id}/status`).send({ status: 'SEATED' });
        expect(seated.status).toBe(200);
        const tab = await db.dineInTab.findFirst({ where: { tableId: r.otherTable.id } });
        expect(tab).toMatchObject({ customerId: null, guestLabel: 'T8', status: 'OPEN', currency: 'GHS' });

        const floor = await request(app).get('/api/business-os/restaurant/tables');
        const t8 = floor.body.tables.find((t) => t.id === r.otherTable.id);
        expect(t8.currentTab).toMatchObject({ customerName: 'T8', walkIn: true });
    });

    test('a ticket for another business\'s tab is refused as an unknown tab, and nothing is written', async () => {
        const a = await seedRestaurant();
        const b = await seedRestaurant();
        asUser(a.owner);
        const opened = await openTab({ walkIn: true, currency: 'GHS', locationId: a.location.id, tableId: a.table.id });
        await addItem(opened.body.id, { productId: a.waakye.id, quantity: 1 });

        asUser(b.owner);
        const foreign = await sendTicket({ dineInTabId: opened.body.id });
        expect(foreign.status).toBe(404);
        expect(foreign.body.code).toBe('TAB_NOT_FOUND');

        const mixed = await sendTicket({ dineInTabId: opened.body.id, businessOrderId: 'some-order' });
        expect(mixed.status).toBe(400);
        // The line's own ticket waits for a waiter (kitchen routing CONFIRM,
        // the default); nothing reached the kitchen and nothing more was written.
        expect(await db.kitchenOrder.count({ where: { dineInTabId: opened.body.id, status: { not: 'PENDING' } } })).toBe(0);
        expect(await db.kitchenOrder.count({ where: { dineInTabId: opened.body.id, status: 'PENDING' } })).toBe(1);
    });

    test('the database itself refuses a walk-in tab with no label', async () => {
        const r = await seedRestaurant();
        for (const label of [null, '  ', '\t\n']) {
            await expect(db.$executeRawUnsafe(
                `INSERT INTO "DineInTab" ("id", "businessProfileId", "customerId", "guestLabel", "status")
                 VALUES ('walk-in-no-label-${Date.now()}', $1, NULL, $2, 'OPEN')`, r.profile.id, label,
            )).rejects.toThrow(/ck_dineintab_walk_in_has_label/);
        }
    });
});
