'use strict';

/**
 * THE ROOM BILL (real PostgreSQL). services/stayFolioService.
 *
 *   R1. Switch off: the guest's bill reads NONE, enabled false; the hotel
 *       cannot post to a room (STAY_FOLIO_DISABLED); nothing is written.
 *   R2. The couple's stay, end to end:
 *       • a cedi walk-in paid at the hotel checks in: the bill opens with the
 *         nights as its first line, labelled with the room;
 *       • the guest adds their companion (friends only), who then sees it;
 *       • the companion orders room service from the menu: the kitchen ticket
 *         says "Room 204";
 *       • the desk posts a minibar charge; a restaurant table is charged to
 *         the room (its lines move, the table's tab closes as ROOM);
 *       • checkout is refused while the bill is open (ROOM_BILL_OPEN);
 *       • the desk brings the bill; the two split it evenly and each pays
 *         their part in cedis; the bill is CLOSED and checkout goes through.
 *   R3. Paid in cash at the desk: the bill ends PAID and checkout goes
 *       through; a bill already brought cannot be cash-closed.
 *   R4. A room move relabels the bill; an empty bill is closed at checkout;
 *       a stay not checked in has no bill; staff of another hotel see nothing.
 *   R5. A guest's room bill does not count as "a table elsewhere": they can
 *       still sit down at the hotel's restaurant.
 */
const request = require('supertest');
const express = require('express');

jest.mock('../middleware/authMiddleware', () => ({
    protect: (req, _res, next) => {
        req.user = global.__RB_USER__;
        next();
    },
    adminOnly: (_req, _res, next) => next(),
}));
jest.mock('../middleware/banGuardMiddleware', () => {
    const actual = jest.requireActual('../middleware/banGuardMiddleware');
    return { ...actual, protectActive: (_req, _res, next) => next(), checkBan: (_req, _res, next) => next() };
});
jest.mock('../middleware/requireKyc', () => ({ requireKyc: () => (_req, _res, next) => next() }));
jest.mock('../middleware/require2FA', () => ({ require2FA: () => (_req, _res, next) => next() }));

const { PrismaClient, Prisma } = require('@prisma/client');

const url = process.env.TEST_DATABASE_URL;
const run = url ? describe : describe.skip;

run('the room bill (real PostgreSQL)', () => {
    jest.setTimeout(60000);
    const priceService = require('../services/businessPriceService');
    const dineInTabService = require('../services/dineInTabService');
    const lifecycle = require('../services/reservationLifecycleService');
    const { HotelOpsService } = require('../services/businessOS/hotelOpsService');

    let db;
    let app;
    let seq = 0;
    let key = 0;
    const NAME = 'RoomBill Test';
    const USER = 'roombill-user';
    const asUser = (user) => { global.__RB_USER__ = user ? { id: user.id } : null; };
    const newKey = () => `rb-test-${Date.now()}-${(key += 1)}`;

    beforeAll(() => {
        db = new PrismaClient();
        app = express();
        app.use(express.json());
        app.set('prisma', db);
        app.use('/api/stays', require('../routes/stayRoutes'));
        app.use('/api/dine-in', require('../routes/dineInRoutes'));
        app.use('/api/shared-bills', require('../routes/sharedBillRoutes'));
        app.use('/api/business-os', require('../routes/businessOSStayFolioRoutes'));
        app.use('/api/business-os', require('../routes/businessOSRoutes'));
    });

    const setSwitches = (on) => db.globalSettings.upsert({
        where: { id: 1 },
        update: { stayFolioEnabled: on, sharedBillsEnabled: on },
        create: { id: 1, stayFolioEnabled: on, sharedBillsEnabled: on },
    });

    async function cleanup() {
        global.__RB_USER__ = null;
        const profiles = await db.businessProfile.findMany({ where: { businessName: { startsWith: NAME } }, select: { id: true } });
        const ids = profiles.map((p) => p.id);
        const users = await db.user.findMany({ where: { username: { startsWith: USER } }, select: { id: true } });
        const userIds = users.map((u) => u.id);
        if (ids.length) {
            const bills = await db.sharedBill.findMany({ where: { businessProfileId: { in: ids } }, select: { id: true } });
            const billIds = bills.map((b) => b.id);
            await db.sharedBillPayment.deleteMany({ where: { billId: { in: billIds } } });
            await db.sharedBill.deleteMany({ where: { id: { in: billIds } } });
            await db.businessLedgerEntry.deleteMany({ where: { businessProfileId: { in: ids } } });
            await db.kitchenOrder.deleteMany({ where: { businessProfileId: { in: ids } } });
            await db.dineInTab.deleteMany({ where: { businessProfileId: { in: ids } } });
            await db.businessNotification.deleteMany({ where: { businessProfileId: { in: ids } } });
            await db.businessTaxPreset.deleteMany({ where: { businessProfileId: { in: ids } } });
            await db.hotelHousekeepingTask.deleteMany({ where: { businessProfileId: { in: ids } } }).catch(() => null);
            await db.reservation.deleteMany({ where: { businessProfileId: { in: ids } } });
            await db.hotelRoom.deleteMany({ where: { businessProfileId: { in: ids } } });
            await db.businessTable.deleteMany({ where: { location: { businessProfileId: { in: ids } } } });
            await db.businessLocation.deleteMany({ where: { businessProfileId: { in: ids } } });
            await db.businessProduct.deleteMany({ where: { businessProfileId: { in: ids } } });
        }
        await db.businessProfile.deleteMany({ where: { businessName: { startsWith: NAME } } });
        if (userIds.length) {
            await db.auditLog.deleteMany({ where: { actorId: { in: userIds } } }).catch(() => null);
            await db.directMessage.deleteMany({ where: { OR: [{ senderId: { in: userIds } }, { receiverId: { in: userIds } }] } });
            await db.friendship.deleteMany({ where: { OR: [{ requesterId: { in: userIds } }, { addresseeId: { in: userIds } }] } });
            await db.transactionHistory.deleteMany({ where: { userId: { in: userIds } } });
            await db.financialOperation.deleteMany({ where: { userId: { in: userIds } } }).catch(() => null);
            await db.notification.deleteMany({ where: { userId: { in: userIds } } }).catch(() => null);
        }
        await db.user.deleteMany({ where: { username: { startsWith: USER } } });
    }

    beforeEach(async () => { await cleanup(); await setSwitches(true); });
    afterAll(async () => { await cleanup(); await setSwitches(false); await db.$disconnect(); });

    async function seedUser(role, ghs = '0') {
        seq += 1;
        const stamp = `${Date.now()}-${seq}`;
        return db.user.create({
            data: {
                username: `${USER}-${role}${stamp}`,
                email: `roombill-${role}${stamp}@t.test`,
                password: 'x',
                azamanId: `AZM-${String(600000000 + (Date.now() % 100000000) + seq).slice(-9)}`,
                nativeGhsBalance: ghs,
                // The bill shares here are above the unverified cap; payers are verified, as the live pay routes require.
                kycStatus: 'VERIFIED',
            },
        });
    }

    async function seedHotel() {
        seq += 1;
        const owner = await seedUser('o');
        const profile = await db.businessProfile.create({
            data: {
                userId: owner.id,
                businessName: `${NAME} ${Date.now()}-${seq}`,
                bizId: `BIZ-RB-${seq}-${String(Date.now()).slice(-6)}`,
                category: 'HOSPITALITY',
                kybStatus: 'VERIFIED',
                isVerified: true,
                selfServiceDineIn: true,
            },
        });
        const location = await db.businessLocation.create({
            data: { businessProfileId: profile.id, label: 'Labadi', address: 'Accra', latitude: 5.56, longitude: -0.15 },
        });
        const room = await db.hotelRoom.create({
            data: {
                businessProfileId: profile.id, locationId: location.id, roomNumber: '204', roomType: 'DELUXE', floor: 2, capacity: 2,
                basePriceUsdc: 0, basePriceGhs: '450.00', amenities: [], imageUrls: [],
            },
        });
        const spare = await db.hotelRoom.create({
            data: {
                businessProfileId: profile.id, locationId: location.id, roomNumber: '305', roomType: 'DELUXE', floor: 3, capacity: 2,
                basePriceUsdc: 0, basePriceGhs: '450.00', amenities: [], imageUrls: [],
            },
        });
        const table = await db.businessTable.create({ data: { locationId: location.id, label: 'T3' } });
        const mk = async (name, ghs) => {
            const product = await db.businessProduct.create({
                data: { businessProfileId: profile.id, locationId: location.id, name, priceUsdc: '999', slug: `rb-${name}-${Date.now()}-${seq}` },
            });
            await db.$transaction((tx) => priceService.setPrice(tx, {
                businessProductId: product.id, amountGhs: ghs, confirmedByType: 'BUSINESS', confirmedById: String(owner.id),
            }));
            return product;
        };
        const jollof = await mk('Jollof', '12.35');
        const banku = await mk('Banku', '10.00');
        return { owner, profile, location, room, spare, table, jollof, banku };
    }

    const walkIn = (h, guest, roomId = h.room.id) => new HotelOpsService(db).createWalkIn(h.profile.id, { customerId: guest.id, roomId, nights: 2 });
    const bill = (user, rid) => { asUser(user); return request(app).get(`/api/stays/${rid}/bill`); };
    const staff = (h, method, path, body) => {
        asUser(h.owner);
        const r = request(app)[method](`/api/business-os/hotel/stays/${path}`);
        return method === 'get' ? r : r.send(body || {});
    };

    test('a reviewed desk charge is committed with its receipt and concurrent submissions add only one line', async () => {
        const h = await seedHotel();
        const stay = await walkIn(h, await seedUser('g'));
        const opened = await staff(h, 'post', `${stay.id}/open`, { roomId: h.room.id });
        expect(opened.body.data).toMatchObject({ status: 'OPEN', reviewedCharges: true });
        const initial = opened.body.data;
        const body = {
            name: 'Laundry', priceGhs: '7.10', quantity: 3,
            expectedTabId: initial.tabId, expectedRoomId: h.room.id,
            expectedItemIds: initial.items.map((item) => item.id),
            expectedTotalGhs: initial.totals.totalGhs,
        };
        const post = (token, patch = {}) => {
            const req = request(app).post(`/api/business-os/hotel/stays/${stay.id}/charges/reviewed`);
            if (token) req.set('Idempotency-Key', token);
            return req.send({ ...body, ...patch });
        };
        expect((await post(null)).body.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
        expect((await post(newKey(), { expectedRoomId: h.spare.id })).body.code).toBe('STAY_CHANGED');
        expect((await post(newKey(), { expectedTotalGhs: '1.00' })).body.code).toBe('BILL_TOTAL_CHANGED');
        const firstKey = newKey();
        const [a, b] = await Promise.all([post(firstKey), post(firstKey)]);
        const saved = [a, b].find((response) => response.status === 201);
        expect(saved?.body).toEqual({
            success: true, charge: {
                reservationId: stay.id, roomId: h.room.id, tabId: initial.tabId, itemId: expect.any(String),
            },
        });
        for (const response of [a, b]) {
            if (response.status === 201) expect(response.text).toBe(saved.text);
            else expect(response.body.code).toBe('IDEMPOTENCY_IN_PROGRESS');
        }
        expect((await post(firstKey)).text).toBe(saved.text);
        expect((await post(firstKey, { priceGhs: '7.11' })).body.code).toBe('IDEMPOTENCY_PAYLOAD_CONFLICT');
        expect((await post(newKey())).body.code).toBe('BILL_TOTAL_CHANGED');
        const operation = await db.financialOperation.findFirst({ where: { key: firstKey, userId: h.owner.id } });
        expect(operation).toMatchObject({ status: 'COMMITTED', statusCode: 201, responseBody: saved.text });
        const latest = (await staff(h, 'get', `${stay.id}/bill`)).body.data;
        expect(latest.items.filter((item) => item.name === 'Laundry')).toEqual([
            expect.objectContaining({
                id: saved.body.charge.itemId, unitPriceGhs: '7.10', quantity: 3, lineTotalGhs: '21.30', postedByHotel: true,
            }),
        ]);
        // Two independent desk confirmations from the same review cannot both post.
        body.expectedItemIds = latest.items.map((item) => item.id);
        body.expectedTotalGhs = latest.totals.totalGhs;
        const pair = await Promise.all([post(newKey()), post(newKey())]);
        expect(pair.map((response) => response.status).sort()).toEqual([201, 409]);
        expect(pair.find((response) => response.status === 409).body.code).toBe('BILL_TOTAL_CHANGED');
    });

    test('R1: switch off — nothing opens, nothing is posted', async () => {
        await setSwitches(false);
        const h = await seedHotel();
        const guest = await seedUser('g');
        const stay = await walkIn(h, guest);
        const v = await bill(guest, stay.id);
        expect(v.status).toBe(200);
        expect(v.body.data).toMatchObject({ enabled: false, status: 'NONE', tabId: null, items: [] });
        const post = await staff(h, 'post', `${stay.id}/charges`, { name: 'Minibar', priceGhs: '25.00' });
        expect(post.status).toBe(403);
        expect(post.body.code).toBe('STAY_FOLIO_DISABLED');
        expect(await db.dineInTab.count({ where: { businessProfileId: h.profile.id } })).toBe(0);
        // Checkout is not held when there is no bill.
        await expect(lifecycle.checkOutReservation(db, { reservationId: stay.id, businessProfileId: h.profile.id }))
            .resolves.toMatchObject({ status: 'CHECKED_OUT' });
    });

    test('R2: the couple\'s stay, from check-in to a split bill and checkout', async () => {
        const h = await seedHotel();
        const ama = await seedUser('ama', '600');
        const kofi = await seedUser('kofi', '600');
        const stranger = await seedUser('x');
        const stay = await walkIn(h, ama);
        expect(stay.status).toBe('CHECKED_IN');

        // The bill opens with the nights (paid at the hotel, in cedis).
        const first = await bill(ama, stay.id);
        expect(first.status).toBe(200);
        const tabId = first.body.data.tabId;
        expect(first.body.data).toMatchObject({
            enabled: true, status: 'OPEN', label: 'Room 204', settled: false,
            viewer: { role: 'HOST', canAddCompanion: true, canOrder: true, canPay: false },
        });
        expect(first.body.data.items).toEqual([expect.objectContaining({ name: 'Room 204 · 2 nights', lineTotalGhs: '900.00', postedByHotel: true })]);

        // Not a stranger's bill; companions must be friends.
        expect((await bill(stranger, stay.id)).status).toBe(404);
        asUser(ama);
        const notFriend = await request(app).post(`/api/stays/${stay.id}/companions`).send({ userId: kofi.id });
        expect(notFriend.status).toBe(403);
        expect(notFriend.body.code).toBe('NOT_FRIENDS');
        await db.friendship.create({ data: { requesterId: ama.id, addresseeId: kofi.id, status: 'ACCEPTED' } });
        asUser(ama);
        // Friends, but one of them blocked the other: refused without saying which.
        for (const [blockerId, blockedId] of [[ama.id, kofi.id], [kofi.id, ama.id]]) {
            await db.userBlock.create({ data: { blockerId, blockedId } });
            const refused = await request(app).post(`/api/stays/${stay.id}/companions`).send({ userId: kofi.id });
            expect([refused.status, refused.body.code, refused.body.message]).toEqual([403, 'CANNOT_CONTACT', 'You cannot send this to them.']);
            await db.userBlock.deleteMany({ where: { blockerId, blockedId } });
        }
        const added = await request(app).post(`/api/stays/${stay.id}/companions`).send({ userId: kofi.id });
        expect(added.status).toBe(201);
        expect(added.body.data.companions.map((c) => c.id)).toEqual([kofi.id]);
        const kofiView = await bill(kofi, stay.id);
        expect(kofiView.body.data.viewer).toMatchObject({ role: 'GUEST', canAddCompanion: false, canOrder: true });

        // Room service: Kofi orders from the menu; the kitchen ticket says the room.
        asUser(kofi);
        const ordered = await request(app).post(`/api/dine-in/tabs/${tabId}/customer-items`).send({ productId: h.jollof.id, quantity: 1 });
        expect(ordered.status).toBeLessThan(300);
        const tickets = await db.kitchenOrder.findMany({ where: { dineInTabId: tabId } });
        expect(tickets).toHaveLength(1);
        expect(tickets[0].tableNumber).toBe('Room 204');

        // The desk posts the minibar (not a kitchen order).
        const minibar = await staff(h, 'post', `${stay.id}/charges`, { name: 'Minibar', priceGhs: '25.00' });
        expect(minibar.status).toBe(201);
        expect(await db.kitchenOrder.count({ where: { dineInTabId: tabId } })).toBe(1);
        const badPrice = await staff(h, 'post', `${stay.id}/charges`, { name: 'Minibar', priceGhs: '25.001' });
        expect(badPrice.status).toBe(400);

        // A table at the hotel's restaurant is charged to the room.
        const tableTab = await db.dineInTab.create({
            data: { businessProfileId: h.profile.id, locationId: h.location.id, tableId: h.table.id, status: 'OPEN', currency: 'GHS', guestLabel: 'T3' },
        });
        await dineInTabService.addItem(db, { tabId: tableTab.id, businessProfileId: h.profile.id, productId: h.banku.id, quantity: 1, userId: h.owner.id });
        const charged = await staff(h, 'post', `${stay.id}/charge-table`, { tabId: tableTab.id });
        expect(charged.status).toBe(200);
        expect(charged.body.moved).toBe(1);
        expect(await db.dineInTab.findUnique({ where: { id: tableTab.id } })).toMatchObject({ status: 'CLOSED', paymentMethod: 'ROOM' });

        const full = await staff(h, 'get', `${stay.id}/bill`);
        expect(full.status).toBe(200);
        expect(full.body.data.items.map((i) => [i.name, i.lineTotalGhs])).toEqual([
            ['Room 204 · 2 nights', '900.00'],
            ['Jollof', '12.35'],
            ['Minibar', '25.00'],
            ['Banku', '10.00'],
        ]);
        expect(full.body.data.totals).toEqual({ subtotalGhs: '947.35', taxTotalGhs: '0.00', totalGhs: '947.35' });
        const jollofLine = full.body.data.items.find((i) => i.name === 'Jollof');
        expect(jollofLine).toMatchObject({ postedByHotel: false, orderedBy: expect.objectContaining({ id: kofi.id }) });

        // Checkout waits for the bill.
        await expect(lifecycle.checkOutReservation(db, { reservationId: stay.id, businessProfileId: h.profile.id }))
            .rejects.toMatchObject({ code: 'ROOM_BILL_OPEN', tabId, billStatus: 'OPEN' });
        expect((await db.reservation.findUnique({ where: { id: stay.id } })).status).toBe('CHECKED_IN');

        // The desk brings the bill; the two split it evenly and each pays.
        const brought = await staff(h, 'post', `${stay.id}/finalize`);
        expect(brought.status).toBe(200);
        expect(brought.body.data.status).toBe('FINALIZED');
        expect((await bill(ama, stay.id)).body.data.viewer).toMatchObject({ canOrder: false, canPay: true, canAddCompanion: false });

        asUser(ama);
        const even = await request(app).put(`/api/shared-bills/dine-in/${tabId}/split`).send({ mode: 'EVEN' });
        expect(even.status).toBe(200);
        expect(even.body.bill.shares.map((s) => s.amountGhs).sort()).toEqual(['473.67', '473.68']);
        for (const person of [kofi, ama]) {
            asUser(person);
            const v = await request(app).get(`/api/shared-bills/dine-in/${tabId}`);
            const mine = v.body.bill.shares.find((s) => s.person.id === person.id);
            asUser(person);
            const paid = await request(app).post(`/api/shared-bills/dine-in/${tabId}/pay`).set('Idempotency-Key', newKey()).send({ expectedAmountGhs: mine.amountGhs });
            expect(paid.status).toBe(200);
            expect(paid.body.receipt).toBeTruthy();
        }
        const closed = await db.dineInTab.findUnique({ where: { id: tabId } });
        expect(closed.status).toBe('CLOSED');
        expect(new Prisma.Decimal(closed.grandTotalGhs).toFixed(2)).toBe('947.35');
        const after = (await bill(ama, stay.id)).body.data;
        expect(after).toMatchObject({ status: 'CLOSED', settled: true });

        await expect(lifecycle.checkOutReservation(db, { reservationId: stay.id, businessProfileId: h.profile.id }))
            .resolves.toMatchObject({ status: 'CHECKED_OUT' });
        // Nothing more can be posted to a settled bill.
        const late = await staff(h, 'post', `${stay.id}/charges`, { name: 'Late snack', priceGhs: '5.00' });
        expect(late.status).toBe(409);
    });

    test('only the hotel desk can send the exact reviewed room bill to its guest', async () => {
        const h = await seedHotel();
        const stay = await walkIn(h, await seedUser('g'));
        const added = await staff(h, 'post', `${stay.id}/charges`, { productId: h.jollof.id, quantity: 2 });
        const bill = added.body.data;
        const ids = bill.items.map((item) => item.id);
        const review = { expectedRoomId: h.room.id, expectedTabId: bill.tabId,
            expectedItemIds: ids, expectedTotalGhs: bill.totals.totalGhs };
        const bring = (changes = {}) => staff(h, 'post', `${stay.id}/finalize`, { ...review, ...changes });
        await expect(require('../services/dineInTabService').finalizeTab(db, {
            tabId: bill.tabId, businessProfileId: h.profile.id,
        })).rejects.toThrow('Tab not found');
        expect((await bring({ expectedRoomId: null })).status).toBe(400);
        expect((await bring({ expectedItemIds: ids.concat(ids[0]) })).status).toBe(400);
        expect((await bring({ expectedTabId: 'other' })).body.code).toBe('BILL_CHANGED');
        expect((await bring({ expectedRoomId: 'other' })).body.code).toBe('STAY_CHANGED');
        expect((await bring({ expectedTotalGhs: '1.00' })).body.code).toBe('BILL_CHANGED');
        const replacement = newKey();
        await db.dineInTabItem.update({ where: { id: ids[1] }, data: { id: replacement } });
        expect((await bring()).body.code).toBe('BILL_CHANGED');
        expect((await db.dineInTab.findUnique({ where: { id: bill.tabId } })).status).toBe('OPEN');
        const fresh = ids.map((id, i) => i === 1 ? replacement : id).reverse();
        expect((await bring({ expectedItemIds: fresh })).body.data.status).toBe('FINALIZED');
        expect((await bring({ expectedItemIds: fresh })).status).toBe(409);
    });

    test('the reviewed hotel tax survives a later rate change, direct MoMo confirmation and receipt history', async () => {
        const { TABLE } = require('../services/outsidePayments/kinds');
        const h = await seedHotel();
        const guest = await seedUser('tax');
        const stay = await walkIn(h, guest);
        const businessProfileId = h.profile.id;
        const tax = await db.businessTaxPreset.create({
            data: { businessProfileId, name: 'Hotel tax', type: 'PERCENTAGE', value: '5', isDefault: true },
        });
        const rate = value => db.businessTaxPreset.update({ where: { id: tax.id }, data: { value } });
        const added = await staff(h, 'post', `${stay.id}/charges`, { productId: h.jollof.id, quantity: 2 });
        const { tabId, items, totals } = added.body.data;
        const bring = expectedTotalGhs => staff(h, 'post', `${stay.id}/finalize`, {
            expectedRoomId: h.room.id, expectedTabId: tabId, expectedItemIds: items.map(item => item.id), expectedTotalGhs,
        });
        const deskBill = async () => (await staff(h, 'get', `${stay.id}/bill`)).body.data;
        const guestBill = async () => (await bill(guest, stay.id)).body.data;
        const tab = () => db.dineInTab.findUniqueOrThrow({ where: { id: tabId } });
        const due = () => db.$transaction(tx => TABLE.load(tx, tabId, { lock: true }));
        const expected = { subtotalGhs: '924.70', taxTotalGhs: '92.47', totalGhs: '1017.17' };

        // An OPEN bill follows the current preset. An out-of-date review cannot freeze it.
        await rate('10');
        expect((await bring(totals.totalGhs)).body.code).toBe('BILL_CHANGED');
        expect(await deskBill()).toMatchObject({ status: 'OPEN', totals: expected });
        expect((await bring(expected.totalGhs)).body.data).toMatchObject({ status: 'FINALIZED', totals: expected });
        const issued = await tab();
        expect([issued.subtotalGhs, issued.taxTotalGhs, issued.grandTotalGhs].map(v => v.toFixed(2)))
            .toEqual(['924.70', '92.47', '1017.17']);

        await rate('15');
        expect(await guestBill()).toMatchObject({ status: 'FINALIZED', totals: expected });
        expect(await due()).toMatchObject({ amount: expected.totalGhs, open: true, payer: guest.id, blocked: null });

        // Use the room's real outside-payment adapter, reloading it under the
        // confirmation lock as the merchant review does, without sending any money.
        await rate('20');
        await db.$transaction(async tx => {
            const current = await TABLE.load(tx, tabId, { lock: true });
            expect(current.amount).toBe(expected.totalGhs);
            await TABLE.confirm(tx, current, { method: 'MOMO', actor: { id: h.owner.id }, now: new Date(), test: false });
        });
        await rate('25');
        const receipt = { status: 'PAID', paymentMethod: 'MOMO', settled: true, totals: expected };
        expect(await guestBill()).toMatchObject(receipt);
        expect(await deskBill()).toMatchObject(receipt);
        expect(await due()).toMatchObject({ paid: true, open: false, amount: expected.totalGhs });
        asUser(guest);
        const shared = await request(app).get(`/api/shared-bills/dine-in/${tabId}`).expect(200);
        expect(shared.body.totals).toMatchObject(expected);
        const entries = await db.businessLedgerEntry.findMany({
            where: { businessProfileId, sourceId: tabId, sourceType: 'DINE_IN_OUTSIDE' },
        });
        expect(entries).toHaveLength(1);
        expect(entries[0].amountGhs.toFixed(2)).toBe(expected.totalGhs);
        expect(entries[0].metadata).toMatchObject({
            paidOutsideAzaman: true, paymentMethod: 'MOMO', subtotal: expected.subtotalGhs, taxTotal: expected.taxTotalGhs,
        });
    });

    test('a desk cash review binds room, tab and exact lines even at the same total', async () => {
        const h = await seedHotel();
        const stay = await walkIn(h, await seedUser('g'));
        const added = await staff(h, 'post', `${stay.id}/charges`, { productId: h.jollof.id, quantity: 2 });
        const bill = added.body.data;
        const initialIds = bill.items.map((line) => line.id);
        expect(initialIds.length).toBeGreaterThan(1);
        const body = {
            cashReceived: '1000.00', idempotencyKey: newKey(), expectedTotalGhs: bill.totals.totalGhs,
            expectedRoomId: h.room.id, expectedTabId: bill.tabId, expectedItemIds: initialIds,
        };
        const pay = (patch = {}) => staff(h, 'post', `${stay.id}/settle-cash`, { ...body, ...patch });
        expect((await pay({ expectedRoomId: null })).status).toBe(400);
        expect((await pay({ expectedItemIds: initialIds.concat(initialIds[0]) })).status).toBe(400);
        expect((await pay({ expectedTabId: 'other' })).body.code).toBe('BILL_CHANGED');
        expect((await pay({ expectedRoomId: 'other' })).body.code).toBe('STAY_CHANGED');
        // Simulate another desk replacing a line with an equal-price item.
        const replacement = newKey();
        await db.dineInTabItem.update({ where: { id: initialIds[1] }, data: { id: replacement } });
        expect((await pay()).body.code).toBe('BILL_CHANGED');
        expect(await db.dineInTab.findUnique({ where: { id: bill.tabId } })).toMatchObject({
            status: 'OPEN', idempotencyKey: null,
        });
        const latest = initialIds.map((id) => id === initialIds[1] ? replacement : id);
        expect((await pay({ expectedItemIds: latest })).body.data).toMatchObject({ settled: true });
        expect((await pay({ expectedItemIds: [...latest].reverse() })).body.message).toMatch(/Duplicate/);
        expect((await pay()).body.code).toBe('IDEMPOTENCY_KEY_CONFLICT');
    });

    test('R3: paid in cash at the desk', async () => {
        const h = await seedHotel();
        const guest = await seedUser('g');
        const stay = await walkIn(h, guest);
        await staff(h, 'post', `${stay.id}/charges`, { productId: h.jollof.id, quantity: 2 });
        const k = newKey();
        const cash = await staff(h, 'post', `${stay.id}/settle-cash`, { cashReceived: '1000.00', idempotencyKey: k });
        expect(cash.status).toBe(200);
        expect(cash.body).toMatchObject({ currency: 'GHS' });
        expect(new Prisma.Decimal(cash.body.grandTotal).toFixed(2)).toBe('924.70');
        expect(new Prisma.Decimal(cash.body.change).toFixed(2)).toBe('75.30');
        expect(cash.body.data).toMatchObject({ status: 'PAID', settled: true, paymentMethod: 'CASH' });
        // The same request again changes nothing.
        const again = await staff(h, 'post', `${stay.id}/settle-cash`, { cashReceived: '1000.00', idempotencyKey: k });
        expect(again.status).toBe(200);
        expect(again.body.message).toMatch(/Duplicate/);
        await expect(lifecycle.checkOutReservation(db, { reservationId: stay.id, businessProfileId: h.profile.id }))
            .resolves.toMatchObject({ status: 'CHECKED_OUT' });

        // A bill already brought for payment in the app is not cash-closed.
        const other = await seedUser('g2');
        const stay2 = await walkIn(h, other, h.spare.id);
        await staff(h, 'post', `${stay2.id}/charges`, { name: 'Laundry', priceGhs: '30.00' });
        await staff(h, 'post', `${stay2.id}/finalize`);
        const refused = await staff(h, 'post', `${stay2.id}/settle-cash`, { cashReceived: '2000.00' });
        expect(refused.status).toBe(409);
        expect(refused.body.code).toBe('TAB_ALREADY_CLOSED');
    });

    test('staff open a bill once for an accountless walk-in without posting an extra charge', async () => {
        const h = await seedHotel();
        const stay = await new HotelOpsService(db).createWalkIn(h.profile.id, {
            guestName: 'Yaa Asante', roomId: h.room.id, nights: 2, depositGhs: '200.03',
        });
        const open = (roomId) => staff(h, 'post', `${stay.id}/open`, { roomId });
        expect((await staff(h, 'get', `${stay.id}/bill`)).body.data.status).toBe('NONE');
        expect((await open(h.spare.id)).status).toBe(409);
        await setSwitches(false);
        expect((await open(h.room.id)).status).toBe(403);
        await setSwitches(true);
        const [a, b] = await Promise.all([open(h.room.id), open(h.room.id)]);
        expect([a.status, b.status]).toEqual([200, 200]);
        expect(a.body.data.tabId).toBe(b.body.data.tabId);
        expect(a.body.data.items).toHaveLength(1);
        expect(a.body.data.totals.totalGhs).toBe('699.97');
    });

    test('cash is reviewed against the current bill and reconciled independently after reopening', async () => {
        const h = await seedHotel();
        const guest = await seedUser('cash');
        const stay = await walkIn(h, guest);
        const read = async () => (await staff(h, 'get', `${stay.id}/bill`)).body.data;
        const opened = await bill(guest, stay.id);
        const tabId = opened.body.data.tabId;
        expect(await read()).toMatchObject({ reviewedCash: true, cashRecord: null, totals: { totalGhs: '900.00' } });
        const cash = { idempotencyKey: newKey(), cashReceived: '1000.00', expectedTotalGhs: '900.00' };
        const settle = (data) => staff(h, 'post', `${stay.id}/settle-cash`, data);
        await staff(h, 'post', `${stay.id}/charges`, { name: 'Laundry', priceGhs: '9.07' });
        expect((await settle(cash)).body.code).toBe('BILL_TOTAL_CHANGED');
        expect((await read()).status).toBe('OPEN');
        const reviewed = { ...cash, expectedTotalGhs: '909.07' };
        const paid = await settle(reviewed);
        expect(paid.status).toBe(200);
        const receipt = paid.body.data.cashRecord;
        expect(receipt).toEqual({
            match: 'MATCHED', receiptId: expect.any(String), paidAt: expect.any(String),
            currency: 'GHS', amountGhs: '909.07', receivedGhs: '1000.00', changeGhs: '90.93',
        });
        expect((await settle(reviewed)).body.data.cashRecord).toEqual(receipt);
        expect((await settle(cash)).body.code).toBe('IDEMPOTENCY_KEY_CONFLICT');
        expect((await bill(guest, stay.id)).body.data).not.toHaveProperty('cashRecord');
        const businessProfileId = h.profile.id;
        await db.businessTaxPreset.create({
            data: { businessProfileId, name: 'New VAT', type: 'PERCENTAGE', value: '10', isDefault: true },
        });
        expect(await read()).toMatchObject({ totals: { totalGhs: '909.07' }, cashRecord: receipt });

        const where = { id: receipt.receiptId };
        const row = await db.businessLedgerEntry.findUniqueOrThrow({ where });
        expect(row.sourceId).toBe(tabId);
        const copy = { businessProfileId, currency: 'GHS', type: 'INCOME', category: row.category,
            description: row.description, sourceId: tabId, sourceType: 'DINE_IN_CASH', amountGhs: '909.07' };
        const second = await db.businessLedgerEntry.create({ data: copy });
        expect((await read()).cashRecord.match).toBe('DUPLICATE');
        await db.businessLedgerEntry.delete({ where: { id: second.id } });
        const reversal = await db.businessLedgerEntry.create({
            data: { ...copy, amountGhs: '-909.07', reversalOfId: row.id },
        });
        expect((await read()).cashRecord.match).toBe('REVERSED');
        await db.businessLedgerEntry.delete({ where: { id: reversal.id } });
        await db.businessLedgerEntry.update({ where, data: { amountGhs: '909.08' } });
        expect((await read()).cashRecord.match).toBe('MISMATCH');
        await db.businessLedgerEntry.delete({ where });
        expect((await read()).cashRecord.match).toBe('MISSING');
    });

    test('R4: room move, empty bill, before check-in, another hotel', async () => {
        const h = await seedHotel();
        const guest = await seedUser('g');
        const stay = await walkIn(h, guest);
        const opened = await bill(guest, stay.id);
        await new HotelOpsService(db).moveRoom(stay.id, { newRoomId: h.spare.id, reason: 'Air conditioning' }, h.profile.id);
        expect((await db.dineInTab.findUnique({ where: { id: opened.body.data.tabId } })).guestLabel).toBe('Room 305');
        expect((await bill(guest, stay.id)).body.data.label).toBe('Room 305');

        // Another hotel's staff cannot see or post to it.
        const other = await seedHotel();
        asUser(other.owner);
        expect((await request(app).get(`/api/business-os/hotel/stays/${stay.id}/bill`)).status).toBe(404);
        asUser(other.owner);
        expect((await request(app).post(`/api/business-os/hotel/stays/${stay.id}/charges`).send({ name: 'X', priceGhs: '1.00' })).status).toBe(404);

        // An empty bill: delete the nights line to simulate a paid stay; checkout closes it.
        await db.dineInTabItem.deleteMany({ where: { dineInTabId: opened.body.data.tabId } });
        await expect(lifecycle.checkOutReservation(db, { reservationId: stay.id, businessProfileId: h.profile.id }))
            .resolves.toMatchObject({ status: 'CHECKED_OUT' });
        expect((await db.dineInTab.findUnique({ where: { id: opened.body.data.tabId } })).status).toBe('CLOSED');

        // A stay not checked in has no bill.
        const booked = await db.reservation.create({
            data: {
                businessProfileId: h.profile.id, customerId: guest.id, serviceItemId: h.room.id, status: 'CONFIRMED',
                startDatetime: new Date(Date.now() + 7 * 86400000), endDatetime: new Date(Date.now() + 9 * 86400000),
                partySize: 2, reservationRef: `RB-${Date.now()}`, amountUsdc: 0, currency: 'GHS', amountGhs: '900.00',
            },
        });
        expect((await bill(guest, booked.id)).body.data).toMatchObject({ status: 'NONE', tabId: null });
        const early = await staff(h, 'post', `${booked.id}/charges`, { name: 'X', priceGhs: '1.00' });
        expect(early.status).toBe(409);
        expect(early.body.code).toBe('STAY_NOT_CHECKED_IN');
    });

    test('R5: a room bill is not "a table elsewhere"', async () => {
        const h = await seedHotel();
        const guest = await seedUser('g');
        const stay = await walkIn(h, guest);
        await bill(guest, stay.id);
        asUser(h.owner);
        const qr = await request(app).get(`/api/business-os/restaurant/tables/${h.table.id}/qr`);
        expect(qr.status).toBe(200);
        asUser(guest);
        const sat = await request(app).post(`/api/dine-in/tables/${qr.body.qr.token}/join`).send({});
        expect(sat.status).toBeLessThan(300);
        const tabs = await db.dineInTab.findMany({ where: { customerId: guest.id, status: 'OPEN' } });
        expect(tabs).toHaveLength(2);
    });
});
