/**
 * Shared bills and "pay for me" on real PostgreSQL, through the real routers
 * (the Idempotency-Key authority included; only sign-in, KYC and the second
 * factor are stood in for).
 *
 * WHAT THIS PROVES
 *   • with the admin switch off nothing changes: a second scanner is refused
 *     TABLE_OCCUPIED and every shared-bill route says SHARED_BILLS_DISABLED;
 *   • with it on, a friend scanning the same table joins the host's tab as a
 *     guest, orders to it, and each line records who ordered it;
 *   • nobody waits for a split: by default each pays what they ordered (a
 *     waiter's line shared, tax in proportion, to the pesewa); anyone at the
 *     table says who had a line until money is paid on it; only the host
 *     switches to evenly (odd pesewa to the first) or custom amounts that
 *     must add up, only before anyone pays, and everyone is told;
 *   • "pay the rest": one person pays every unpaid share, each in its
 *     person's name, and the tab closes;
 *   • paying a share moves cedis wallet → business wallet with the fee, posts
 *     a balanced GHS ledger entry, a business income line per payment, and
 *     closes the tab when the last share is paid;
 *   • a repeated payment (same key, or a new key) never charges twice;
 *   • two people paying the last share at once: one payment, one refusal;
 *   • "pay for me": only to a friend, the friend can decline, the friend's
 *     payment is "paid by friend for owner" and both read the receipt; a card
 *     expires when the share is paid by someone else;
 *   • not enough cedis is refused with nothing written.
 */
const request = require('supertest');
const express = require('express');

jest.mock('../middleware/authMiddleware', () => ({
    protect: (req, _res, next) => {
        const header = req.headers['x-test-user'];
        req.user = header ? { id: Number(header) } : global.__SB_USER__;
        next();
    },
    adminOnly: (_req, _res, next) => next(),
}));
jest.mock('../middleware/banGuardMiddleware', () => {
    const actual = jest.requireActual('../middleware/banGuardMiddleware');
    return { ...actual, protectActive: (_req, _res, next) => next() };
});
jest.mock('../middleware/requireKyc', () => ({ requireKyc: () => (_req, _res, next) => next() }));
jest.mock('../middleware/require2FA', () => ({ require2FA: () => (_req, _res, next) => next() }));

const { PrismaClient, Prisma } = require('@prisma/client');

const url = process.env.TEST_DATABASE_URL;
if (!url) console.warn('[shared-bills] TEST_DATABASE_URL not set — skipping.');
const run = url ? describe : describe.skip;

run('shared bills and pay for me (real PostgreSQL)', () => {
    const dineInRoutes = require('../routes/dineInRoutes');
    const businessOSRoutes = require('../routes/businessOSRoutes');
    const sharedBillRoutes = require('../routes/sharedBillRoutes');
    const priceService = require('../services/businessPriceService');
    const DineInService = require('../services/marketplace/dineInService');
    const dineInTabService = require('../services/dineInTabService');

    let db;
    let app;
    let seq = 0;
    const NAME = 'SharedBill Test';
    const USER = 'sharedbill-user';
    const asUser = (user) => { global.__SB_USER__ = user ? { id: user.id } : null; };
    let key = 0;
    const newKey = () => `sb-test-${Date.now()}-${(key += 1)}`;

    beforeAll(() => {
        db = new PrismaClient();
        app = express();
        app.use(express.json());
        app.set('prisma', db);
        app.use('/api/dine-in', dineInRoutes);
        app.use('/api/business-os', businessOSRoutes);
        app.use('/api/shared-bills', sharedBillRoutes);
    });

    const setSwitch = (on) => db.globalSettings.upsert({
        where: { id: 1 }, update: { sharedBillsEnabled: on }, create: { id: 1, sharedBillsEnabled: on },
    });

    async function cleanup() {
        global.__SB_USER__ = null;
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
            await db.businessTable.deleteMany({ where: { location: { businessProfileId: { in: ids } } } });
            await db.businessLocation.deleteMany({ where: { businessProfileId: { in: ids } } });
            await db.businessProduct.deleteMany({ where: { businessProfileId: { in: ids } } });
        }
        await db.businessProfile.deleteMany({ where: { businessName: { startsWith: NAME } } });
        if (userIds.length) {
            await db.directMessage.deleteMany({ where: { OR: [{ senderId: { in: userIds } }, { receiverId: { in: userIds } }] } });
            await db.friendship.deleteMany({ where: { OR: [{ requesterId: { in: userIds } }, { addresseeId: { in: userIds } }] } });
            await db.transactionHistory.deleteMany({ where: { userId: { in: userIds } } });
            await db.financialOperation.deleteMany({ where: { userId: { in: userIds } } }).catch(() => null);
            await db.notification.deleteMany({ where: { userId: { in: userIds } } }).catch(() => null);
        }
        await db.user.deleteMany({ where: { username: { startsWith: USER } } });
    }

    beforeEach(cleanup);
    afterAll(async () => { await cleanup(); await setSwitch(false); await db.$disconnect(); });

    async function seedUser(role, ghs = '0') {
        seq += 1;
        const stamp = `${Date.now()}-${seq}`;
        return db.user.create({
            data: {
                username: `${USER}-${role}${stamp}`,
                email: `sharedbill-${role}${stamp}@t.test`,
                password: 'x',
                azamanId: `AZM-${String(700000000 + (Date.now() % 100000000) + seq).slice(-9)}`,
                nativeGhsBalance: ghs,
            },
        });
    }

    async function seedRestaurant({ taxPct = null } = {}) {
        seq += 1;
        const owner = await seedUser('o');
        const profile = await db.businessProfile.create({
            data: {
                userId: owner.id,
                businessName: `${NAME} ${Date.now()}-${seq}`,
                bizId: `BIZ-SB-${seq}-${String(Date.now()).slice(-6)}`,
                category: 'FOOD_BEVERAGE',
                kybStatus: 'VERIFIED',
                isVerified: true,
                selfServiceDineIn: true,
            },
        });
        if (taxPct) {
            await db.businessTaxPreset.create({ data: { businessProfileId: profile.id, name: 'VAT', type: 'PERCENTAGE', value: taxPct, isDefault: true } });
        }
        const location = await db.businessLocation.create({
            data: { businessProfileId: profile.id, label: 'Osu', address: 'Accra', latitude: 5.55, longitude: -0.18 },
        });
        const table = await db.businessTable.create({ data: { locationId: location.id, label: 'T7' } });
        const mk = async (name, ghs) => {
            const product = await db.businessProduct.create({
                data: { businessProfileId: profile.id, name, priceUsdc: '999', slug: `sb-${name}-${Date.now()}-${seq}` },
            });
            await db.$transaction((tx) => priceService.setPrice(tx, {
                businessProductId: product.id, amountGhs: ghs, confirmedByType: 'BUSINESS', confirmedById: String(owner.id),
            }));
            return product;
        };
        const jollof = await mk('Jollof', '12.35');
        const banku = await mk('Banku', '10.00');
        asUser(owner);
        const qr = await request(app).get(`/api/business-os/restaurant/tables/${table.id}/qr`);
        expect(qr.status).toBe(200);
        return { owner, profile, location, table, jollof, banku, token: qr.body.qr.token };
    }

    const join = (user, token) => { asUser(user); return request(app).post(`/api/dine-in/tables/${token}/join`).send({}); };
    const order = (user, tabId, productId, quantity = 1) => {
        asUser(user);
        return request(app).post(`/api/dine-in/tabs/${tabId}/customer-items`).send({ productId, quantity });
    };
    const finalize = (r, tabId) => new DineInService(db).finalizeTab(tabId, r.profile.id);
    const view = (user, tabId) => { asUser(user); return request(app).get(`/api/shared-bills/dine-in/${tabId}`); };
    const split = (user, tabId, body) => { asUser(user); return request(app).put(`/api/shared-bills/dine-in/${tabId}/split`).send(body); };
    const line = (user, tabId, itemId, action) => { asUser(user); return request(app).put(`/api/shared-bills/dine-in/${tabId}/lines/${itemId}`).send({ action }); };
    const payRest = (user, tabId, body = {}, k = newKey()) => {
        asUser(user);
        return request(app).post(`/api/shared-bills/dine-in/${tabId}/pay-rest`).set('Idempotency-Key', k).send(body);
    };
    const shareOf = (v, user) => v.body.bill.shares.find((s) => s.person.id === user.id);
    const pay = (user, tabId, body = {}, k = newKey()) => {
        asUser(user);
        return request(app).post(`/api/shared-bills/dine-in/${tabId}/pay`).set('Idempotency-Key', k).send(body);
    };
    const balance = async (u) => new Prisma.Decimal((await db.user.findUnique({ where: { id: u.id }, select: { nativeGhsBalance: true } })).nativeGhsBalance).toFixed(2);
    const befriend = (a, b) => db.friendship.create({ data: { requesterId: a.id, addresseeId: b.id, status: 'ACCEPTED' } });

    /** Host + guest at one table, each ordering, a waiter adding a shared line, finalized. */
    async function tableOfTwo({ taxPct = '15', hostGhs = '500', guestGhs = '500' } = {}) {
        const r = await seedRestaurant({ taxPct });
        const host = await seedUser('h', hostGhs);
        const guest = await seedUser('g', guestGhs);
        const opened = await join(host, r.token);
        expect(opened.status).toBe(201);
        const tabId = opened.body.tab.id;
        const joined = await join(guest, r.token);
        expect(joined.status).toBe(200);
        expect(joined.body.role).toBe('GUEST');
        expect(joined.body.tab.id).toBe(tabId);
        expect((await order(host, tabId, r.jollof.id)).status).toBe(201);
        expect((await order(guest, tabId, r.banku.id)).status).toBe(201);
        // A waiter adds a shared plate for the table.
        await dineInTabService.addItem(db, { tabId, businessProfileId: r.profile.id, name: 'Kelewele', priceGhs: '5.01', quantity: 1, userId: r.owner.id });
        await finalize(r, tabId);
        return { r, host, guest, tabId };
    }

    test('switch off: a second scanner is refused and the routes are closed', async () => {
        await setSwitch(false);
        const r = await seedRestaurant();
        const host = await seedUser('h');
        const other = await seedUser('x');
        expect((await join(host, r.token)).status).toBe(201);
        const second = await join(other, r.token);
        expect(second.status).toBe(409);
        expect(second.body.code).toBe('TABLE_OCCUPIED');
        const tab = await db.dineInTab.findFirst({ where: { businessProfileId: r.profile.id } });
        const res = await view(host, tab.id);
        expect(res.status).toBe(403);
        expect(res.body.code).toBe('SHARED_BILLS_DISABLED');
        expect(await db.dineInTabGuest.count({ where: { dineInTabId: tab.id } })).toBe(0);
    });

    describe('switch on', () => {
        beforeEach(() => setSwitch(true));

        test('a friend at the table joins as a guest; lines say who ordered; splits add up to the pesewa', async () => {
            const { host, guest, tabId } = await tableOfTwo();
            const v = await view(guest, tabId);
            expect(v.status).toBe(200);
            expect(v.body.people.map((p) => [p.id, p.role])).toEqual([[host.id, 'HOST'], [guest.id, 'GUEST']]);
            const byName = Object.fromEntries(v.body.items.map((i) => [i.name, i]));
            expect(byName.Jollof.orderedBy.id).toBe(host.id);
            expect(byName.Banku.orderedBy.id).toBe(guest.id);
            expect(byName.Kelewele.addedByStaff).toBe(true);
            // 27.36 + 15% (4.104 → 4.10) = 31.46
            expect(v.body.totals).toEqual({ subtotalGhs: '27.36', taxTotalGhs: '4.10', totalGhs: '31.46' });
            // Nobody has split anything: by default each pays what they
            // ordered. Host 12.35 + 2.51 = 14.86, guest 10.00 + 2.50 = 12.50
            // (the waiter's 5.01 shared, the odd pesewa to the host). Tax 4.10
            // in proportion: 2.2269 / 1.8730 → 2.22 / 1.87, and the pesewa left
            // over goes to the larger remainder (the host): 2.23 / 1.87.
            expect(v.body.bill.splitMode).toBe('BY_ITEM');
            const amounts = Object.fromEntries(v.body.bill.shares.map((s) => [s.person.id, s.amountGhs]));
            expect(amounts).toEqual({ [host.id]: '17.09', [guest.id]: '14.37' });
            expect(v.body.viewer).toMatchObject({ role: 'GUEST', canChangeSplit: false, canPayRest: true, myShare: { amountGhs: '14.37', status: 'UNPAID' } });
            expect(byName.Kelewele).toMatchObject({ sharedByTable: true, paidForBy: [{ id: host.id }, { id: guest.id }] });
            expect((await view(host, tabId)).body.viewer.canChangeSplit).toBe(true);

            // Only the host changes the whole split; everyone else is told.
            expect((await split(guest, tabId, { mode: 'EVEN' })).body.code).toBe('HOST_ONLY');
            const even = await split(host, tabId, { mode: 'EVEN' });
            expect(even.status).toBe(200);
            expect(even.body.bill.shares.map((s) => s.amountGhs)).toEqual(['15.73', '15.73']);
            await new Promise((r) => setTimeout(r, 300));
            const told = await db.notification.findMany({ where: { userId: guest.id } }).catch(() => null);
            if (told) expect(told.map((n) => n.title).join('|')).toMatch(/changed the split/);
            // Lines are not shared out one by one while the bill is split evenly.
            const kelewele = byName.Kelewele.id;
            expect((await line(guest, tabId, kelewele, 'CLAIM')).body.code).toBe('SPLIT_NOT_BY_ITEM');
            const back = await split(host, tabId, { mode: 'BY_ITEM' });
            expect(Object.fromEntries(back.body.bill.shares.map((s) => [s.person.id, s.amountGhs]))).toEqual(amounts);

            const wrong = await split(host, tabId, { mode: 'CUSTOM', amounts: [{ userId: host.id, amountGhs: '20.00' }, { userId: guest.id, amountGhs: '11.45' }] });
            expect(wrong.status).toBe(422);
            expect(wrong.body).toMatchObject({ code: 'AMOUNTS_DO_NOT_ADD_UP', totalGhs: '31.46', sumGhs: '31.45', differenceGhs: '0.01' });
            const tooFine = await split(host, tabId, { mode: 'CUSTOM', amounts: [{ userId: host.id, amountGhs: '20.001' }, { userId: guest.id, amountGhs: '11.459' }] });
            expect(tooFine.body.code).toBe('INVALID_AMOUNT');
            const right = await split(host, tabId, { mode: 'CUSTOM', amounts: [{ userId: host.id, amountGhs: '20.00' }, { userId: guest.id, amountGhs: '11.46' }] });
            expect(right.status).toBe(200);
            expect(right.body.bill.splitMode).toBe('CUSTOM');
        });

        test('three people, even split: the odd pesewa goes to the first', async () => {
            const r = await seedRestaurant();
            const [a, b, c] = [await seedUser('a'), await seedUser('b'), await seedUser('c')];
            const tabId = (await join(a, r.token)).body.tab.id;
            await join(b, r.token);
            await join(c, r.token);
            await dineInTabService.addItem(db, { tabId, businessProfileId: r.profile.id, name: 'Platter', priceGhs: '10.00', quantity: 1, userId: r.owner.id });
            await finalize(r, tabId);
            const even = await split(a, tabId, { mode: 'EVEN' });
            expect(even.body.bill.shares.map((s) => s.amountGhs)).toEqual(['3.34', '3.33', '3.33']);
        });

        test('paying shares: wallets, fee, ledger, business income per payment, tab closes on the last; never twice', async () => {
            const { r, host, guest, tabId } = await tableOfTwo();

            // No split needed: the guest pays what they ordered straight away.
            // A stale amount (the screen showed something else) writes nothing.
            const stale = await pay(guest, tabId, { expectedAmountGhs: '15.00' });
            expect(stale.status).toBe(409);
            expect(stale.body).toMatchObject({ code: 'SHARE_CHANGED', amountGhs: '14.37' });
            expect(await balance(guest)).toBe('500.00');

            const k = newKey();
            const first = await pay(guest, tabId, { expectedAmountGhs: '14.37' }, k);
            expect(first.status).toBe(200);
            expect(first.body.receipt).toMatchObject({ amountGhs: '14.37', onBehalf: false, bill: { totalGhs: '31.46', paidGhs: '14.37', remainingGhs: '17.09', status: 'OPEN' } });
            expect(await balance(guest)).toBe('485.63');
            // Fee 1.5% of 14.37 = 0.21555 → 0.22; the business gets 14.15.
            expect(await balance(r.owner)).toBe('14.15');
            expect((await db.dineInTab.findUnique({ where: { id: tabId } })).status).toBe('FINALIZED');

            // Same key: the same answer, replayed. New key: already paid, no charge.
            const again = await pay(guest, tabId, { expectedAmountGhs: '14.37' }, k);
            expect(again.status).toBe(200);
            expect(again.body.receipt.paymentId).toBe(first.body.receipt.paymentId);
            const fresh = await pay(guest, tabId);
            expect(fresh.status).toBe(200);
            expect(fresh.body.alreadyPaid).toBe(true);
            expect(await balance(guest)).toBe('485.63');

            // The split is locked once money has moved.
            expect((await split(host, tabId, { mode: 'EVEN' })).body.code).toBe('SPLIT_LOCKED');

            // With a share paid, the tab cannot be cancelled, closed or paid
            // whole by another route; the money stays against the open bill.
            const dineIn = new DineInService(db);
            await expect(dineIn.cancelTab(tabId, r.profile.id)).rejects.toMatchObject({ code: 'SHARED_BILL_PART_PAID' });
            await expect(dineIn.confirmTab(tabId, host.id)).rejects.toMatchObject({ code: 'SHARED_BILL_PART_PAID' });
            await expect(dineIn.confirmAndPay(tabId, host.id)).rejects.toMatchObject({ code: 'SHARED_BILL_PART_PAID' });
            expect((await db.dineInTab.findUnique({ where: { id: tabId } })).status).toBe('FINALIZED');

            const last = await pay(host, tabId);
            expect(last.status).toBe(200);
            expect(last.body.receipt.bill).toMatchObject({ paidGhs: '31.46', remainingGhs: '0.00', status: 'PAID' });
            const tab = await db.dineInTab.findUnique({ where: { id: tabId } });
            expect(tab.status).toBe('CLOSED');
            expect(tab.paymentMethod).toBe('SPLIT');
            expect(new Prisma.Decimal(tab.grandTotalGhs).toFixed(2)).toBe('31.46');

            const income = await db.businessLedgerEntry.findMany({ where: { businessProfileId: r.profile.id, sourceType: 'DINE_IN_SHARED_BILL' } });
            expect(income.map((e) => new Prisma.Decimal(e.amountGhs).toFixed(2)).sort()).toEqual(['14.37', '17.09']);
            expect(income.every((e) => e.currency === 'GHS' && e.amount === null && e.type === 'INCOME')).toBe(true);

            const shares = await db.sharedBillShare.findMany({ where: { bill: { subjectId: tabId } } });
            for (const s of shares) {
                const tx = await db.ledgerTransaction.findUnique({ where: { idempotencyKey: `ledger:shared-bill:pay:${s.id}` }, include: { journalEntries: true } });
                expect(tx).toBeTruthy();
                // Balanced, in cedis: payer debited the share, business and
                // fee credited.
                const sum = (k) => tx.journalEntries.reduce((a, e) => a.plus(e[k]), new Prisma.Decimal(0)).toFixed(2);
                expect(sum('debit')).toBe(new Prisma.Decimal(s.amountGhs).toFixed(2));
                expect(sum('credit')).toBe(sum('debit'));
                expect(tx.journalEntries.map((e) => e.account)).toEqual(expect.arrayContaining([
                    `ghs:user:${s.paidById}:liability`, `ghs:user:${r.owner.id}:liability`, 'revenue:fees:ghs',
                ]));
            }
            expect(await db.sharedBillPayment.count({ where: { bill: { subjectId: tabId } } })).toBe(2);
        });

        test('two people paying the last share at once: one payment', async () => {
            const { host, guest, tabId } = await tableOfTwo();
            await befriend(host, guest);
            // The host sends their part to the guest, then both pay it at the
            // same moment.
            asUser(host);
            const asked = await request(app).post(`/api/shared-bills/dine-in/${tabId}/ask-friend`).send({ friendUserId: guest.id });
            expect(asked.status).toBe(201);
            const reqId = asked.body.request.id;
            asUser(null);
            const [a, b] = await Promise.all([
                request(app).post(`/api/shared-bills/dine-in/${tabId}/pay`).set('x-test-user', String(host.id)).set('Idempotency-Key', newKey()).send({}),
                request(app).post(`/api/shared-bills/requests/${reqId}/pay`).set('x-test-user', String(guest.id)).set('Idempotency-Key', newKey()).send({}),
            ]);
            const statuses = [a.status, b.status].sort();
            // One pays; the other is told it is already paid (or the card
            // has expired), and is charged nothing.
            expect(statuses).toEqual([200, 409]);
            const loser = a.status === 409 ? a : b;
            expect(['SHARE_ALREADY_PAID', 'REQUEST_NOT_PENDING']).toContain(loser.body.code);
            expect(await db.sharedBillPayment.count({ where: { bill: { subjectId: tabId } } })).toBe(1);
            const spent = (Number(await balance(host)) + Number(await balance(guest)));
            expect(spent.toFixed(2)).toBe((1000 - 17.09).toFixed(2));
        });

        test('pay for me: friends only; decline; the friend pays in the owner\'s name; receipts for both', async () => {
            const r = await seedRestaurant();
            const ama = await seedUser('ama', '0');
            const kofi = await seedUser('kofi', '100');
            const stranger = await seedUser('s', '100');
            const tabId = (await join(ama, r.token)).body.tab.id;
            await order(ama, tabId, r.jollof.id, 2);
            await finalize(r, tabId);

            asUser(ama);
            const notFriend = await request(app).post(`/api/shared-bills/dine-in/${tabId}/ask-friend`).send({ friendUserId: stranger.id });
            expect(notFriend.status).toBe(403);
            expect(notFriend.body.code).toBe('NOT_FRIENDS');

            await befriend(kofi, ama);
            // Friends, but one of them blocked the other: refused without saying which, and nothing is sent.
            for (const [blockerId, blockedId] of [[ama.id, kofi.id], [kofi.id, ama.id]]) {
                await db.userBlock.create({ data: { blockerId, blockedId } });
                const refused = await request(app).post(`/api/shared-bills/dine-in/${tabId}/ask-friend`).send({ friendUserId: kofi.id });
                expect([refused.status, refused.body.code, refused.body.message]).toEqual([403, 'CANNOT_CONTACT', 'You cannot send this to them.']);
                await db.userBlock.deleteMany({ where: { blockerId, blockedId } });
            }
            expect(await db.directMessage.count({ where: { receiverId: kofi.id } })).toBe(0);
            const asked = await request(app).post(`/api/shared-bills/dine-in/${tabId}/ask-friend`).send({ friendUserId: kofi.id });
            expect(asked.status).toBe(201);
            const card = await db.directMessage.findUnique({ where: { id: asked.body.messageId } });
            expect(card.messageType).toBe('BILL_PAY_REQUEST');
            expect(card.metadata).toMatchObject({ amountGhs: '24.70', currency: 'GHS', wholeBill: true, status: 'PENDING' });

            // A stranger cannot pay Kofi's card.
            asUser(stranger);
            expect((await request(app).post(`/api/shared-bills/requests/${asked.body.request.id}/pay`).set('Idempotency-Key', newKey()).send({})).status).toBe(404);

            asUser(kofi);
            const declined = await request(app).post(`/api/shared-bills/requests/${asked.body.request.id}/decline`).send({});
            expect(declined.body.request.status).toBe('DECLINED');
            const late = await request(app).post(`/api/shared-bills/requests/${asked.body.request.id}/pay`).set('Idempotency-Key', newKey()).send({});
            expect(late.body.code).toBe('REQUEST_NOT_PENDING');

            asUser(ama);
            const again = await request(app).post(`/api/shared-bills/dine-in/${tabId}/ask-friend`).send({ friendUserId: kofi.id });
            asUser(kofi);
            const paid = await request(app).post(`/api/shared-bills/requests/${again.body.request.id}/pay`).set('Idempotency-Key', newKey()).send({});
            expect(paid.status).toBe(200);
            expect(paid.body.receipt).toMatchObject({ amountGhs: '24.70', onBehalf: true, paidBy: { id: kofi.id }, paidFor: { id: ama.id }, billOwner: { id: ama.id } });
            expect(await balance(kofi)).toBe('75.30');
            expect(await balance(ama)).toBe('0.00');
            const bill = await db.sharedBill.findFirst({ where: { subjectId: tabId } });
            expect(bill.ownerId).toBe(ama.id);
            expect((await db.dineInTab.findUnique({ where: { id: tabId } })).customerId).toBe(ama.id);
            expect((await db.directMessage.findUnique({ where: { id: again.body.messageId } })).metadata.status).toBe('PAID');

            for (const u of [ama, kofi]) {
                asUser(u);
                const receipt = await request(app).get(`/api/shared-bills/payments/${paid.body.receipt.paymentId}/receipt`);
                expect(receipt.status).toBe(200);
                expect(receipt.body.receipt.receiptRef).toBe(paid.body.receipt.receiptRef);
            }
            asUser(stranger);
            expect((await request(app).get(`/api/shared-bills/payments/${paid.body.receipt.paymentId}/receipt`)).status).toBe(404);
        });

        test('a card expires when someone else pays the share; not enough cedis writes nothing', async () => {
            const r = await seedRestaurant();
            const ama = await seedUser('ama', '5');
            const kofi = await seedUser('kofi', '100');
            await befriend(ama, kofi);
            const tabId = (await join(ama, r.token)).body.tab.id;
            await order(ama, tabId, r.banku.id, 1);
            await finalize(r, tabId);
            asUser(ama);
            const asked = await request(app).post(`/api/shared-bills/dine-in/${tabId}/ask-friend`).send({ friendUserId: kofi.id });

            const poor = await pay(ama, tabId);
            expect(poor.status).toBe(402);
            expect(poor.body.code).toBe('INSUFFICIENT_FUNDS');
            expect(await db.sharedBillPayment.count({ where: { bill: { subjectId: tabId } } })).toBe(0);
            expect(await balance(ama)).toBe('5.00');

            await db.user.update({ where: { id: ama.id }, data: { nativeGhsBalance: '50' } });
            expect((await pay(ama, tabId)).status).toBe(200);
            const req = await db.sharedBillPayRequest.findUnique({ where: { id: asked.body.request.id } });
            expect(req.status).toBe('EXPIRED');
            expect((await db.directMessage.findUnique({ where: { id: asked.body.messageId } })).metadata.status).toBe('EXPIRED');
        });

        test('the host removes a guest before anyone pays, not after', async () => {
            const { host, guest, tabId } = await tableOfTwo();
            await split(host, tabId, { mode: 'EVEN' });
            asUser(host);
            const removed = await request(app).delete(`/api/shared-bills/dine-in/${tabId}/guests/${guest.id}`);
            expect(removed.status).toBe(200);
            expect(removed.body.splitReset).toBe(true);
            const v = await view(host, tabId);
            expect(v.body.people).toHaveLength(1);
            // The even split named the guest: back to what each ordered, and
            // with the guest gone the host's part is the whole bill.
            expect(v.body.bill.splitMode).toBe('BY_ITEM');
            expect(v.body.bill.shares.map((s) => [s.person.id, s.amountGhs])).toEqual([[host.id, '31.46']]);
            // The guest's line stays on the bill.
            expect(v.body.items.find((i) => i.name === 'Banku').orderedBy.id).toBe(guest.id);
            // A removed guest can no longer read the bill.
            expect((await view(guest, tabId)).status).toBe(404);
        });

        test('anyone at the table says who had a line, until money is paid on it', async () => {
            const r = await seedRestaurant({ taxPct: null });
            const [ama, kofi, yaw] = [await seedUser('ama', '100'), await seedUser('kofi', '100'), await seedUser('yaw', '100')];
            const tabId = (await join(ama, r.token)).body.tab.id;
            await join(kofi, r.token);
            await join(yaw, r.token);
            await order(ama, tabId, r.jollof.id);
            await order(kofi, tabId, r.banku.id);
            await dineInTabService.addItem(db, { tabId, businessProfileId: r.profile.id, name: 'Kelewele', priceGhs: '6.00', quantity: 1, userId: r.owner.id });
            const open = await view(yaw, tabId);
            const ids = Object.fromEntries(open.body.items.map((i) => [i.name, i.id]));
            // While the tab is open there is no bill yet: a preview by item.
            expect(open.body.bill).toBeNull();
            expect(Object.fromEntries(open.body.preview.byItem.map((p) => [p.userId, p.amountGhs])))
                .toEqual({ [ama.id]: '14.35', [kofi.id]: '12.00', [yaw.id]: '2.00' });
            // Yaw had some of the Banku too: Kofi and Yaw share it.
            const claimed = await line(yaw, tabId, ids.Banku, 'CLAIM');
            expect(claimed.status).toBe(200);
            expect(claimed.body.items.find((i) => i.name === 'Banku').paidForBy.map((p) => p.id)).toEqual([kofi.id, yaw.id]);
            expect((await line(ama, tabId, 'not-a-line', 'CLAIM')).status).toBe(404);
            expect((await line(ama, tabId, ids.Jollof, 'EAT')).body.code).toBe('INVALID_LINE_ACTION');
            await finalize(r, tabId);

            const v = await view(ama, tabId);
            expect(Object.fromEntries(v.body.bill.shares.map((s) => [s.person.id, s.amountGhs])))
                .toEqual({ [ama.id]: '14.35', [kofi.id]: '7.00', [yaw.id]: '7.00' });

            // Kofi pays his part. The Banku and the Kelewele were paid on, so
            // who had them is fixed; Kofi, paid up, cannot take on more lines.
            expect((await pay(kofi, tabId, { expectedAmountGhs: '7.00' })).status).toBe(200);
            expect((await line(yaw, tabId, ids.Banku, 'UNCLAIM')).body.code).toBe('LINE_ALREADY_PAID');
            expect((await line(kofi, tabId, ids.Jollof, 'CLAIM')).body.code).toBe('YOUR_SHARE_PAID');
            // The split mode is locked too.
            expect((await split(ama, tabId, { mode: 'EVEN' })).body.code).toBe('SPLIT_LOCKED');

            // Ama says the Jollof was for the table: only people still to pay
            // share it (6.18 / 6.17); Kofi's paid 7.00 never changes.
            const shared = await line(ama, tabId, ids.Jollof, 'SHARE');
            expect(shared.status).toBe(200);
            const after = Object.fromEntries(shared.body.bill.shares.map((s) => [s.person.id, [s.amountGhs, s.status]]));
            expect(after).toEqual({ [ama.id]: ['8.18', 'UNPAID'], [kofi.id]: ['7.00', 'PAID'], [yaw.id]: ['13.17', 'UNPAID'] });
            expect(shared.body.bill.remainingGhs).toBe('21.35');
        });

        test("pay the rest: one person pays every unpaid share, each in its person's name; never twice", async () => {
            const { r, host, guest, tabId } = await tableOfTwo({ guestGhs: '100' });
            const stale = await payRest(guest, tabId, { expectedAmountGhs: '30.00' });
            expect(stale.status).toBe(409);
            expect(stale.body).toMatchObject({ code: 'AMOUNT_CHANGED', amountGhs: '31.46' });

            const k = newKey();
            const done = await payRest(guest, tabId, { expectedAmountGhs: '31.46' }, k);
            expect(done.status).toBe(200);
            expect(done.body.amountGhs).toBe('31.46');
            expect(done.body.receipts).toHaveLength(2);
            const forHost = done.body.receipts.find((x) => x.paidFor.id === host.id);
            expect(forHost).toMatchObject({ amountGhs: '17.09', onBehalf: true, paidBy: { id: guest.id }, billOwner: { id: host.id } });
            expect(done.body.receipt.bill).toMatchObject({ paidGhs: '31.46', remainingGhs: '0.00', status: 'PAID' });
            expect(await balance(guest)).toBe('68.54');
            expect(await balance(host)).toBe('500.00');
            const tab = await db.dineInTab.findUnique({ where: { id: tabId } });
            expect(tab.status).toBe('CLOSED');
            expect(tab.customerId).toBe(host.id);

            // The same key replays; a new key is told it went through; no charge.
            const again = await payRest(guest, tabId, { expectedAmountGhs: '31.46' }, k);
            expect(again.status).toBe(200);
            expect(again.body.receipts.map((x) => x.paymentId).sort()).toEqual(done.body.receipts.map((x) => x.paymentId).sort());
            const fresh = await payRest(guest, tabId);
            expect(fresh.status).toBe(200);
            expect(fresh.body.alreadyPaid).toBe(true);
            expect((await payRest(host, tabId)).body.code).toBe('BILL_CLOSED');
            expect(await balance(guest)).toBe('68.54');

            const income = await db.businessLedgerEntry.findMany({ where: { businessProfileId: r.profile.id, sourceType: 'DINE_IN_SHARED_BILL' } });
            expect(income.map((e) => new Prisma.Decimal(e.amountGhs).toFixed(2)).sort()).toEqual(['14.37', '17.09']);
            expect(await db.sharedBillPayment.count({ where: { bill: { subjectId: tabId }, payerId: guest.id } })).toBe(2);
        });

        test('pay the rest with too little in the wallet writes nothing', async () => {
            const { host, guest, tabId } = await tableOfTwo({ guestGhs: '20' });
            const poor = await payRest(guest, tabId);
            expect(poor.status).toBe(402);
            expect(poor.body.code).toBe('INSUFFICIENT_FUNDS');
            expect(await balance(guest)).toBe('20.00');
            expect(await db.sharedBillPayment.count({ where: { bill: { subjectId: tabId } } })).toBe(0);
            // After the host pays their part, 14.37 is left, which the guest can pay.
            expect((await pay(host, tabId)).status).toBe(200);
            const rest = await payRest(guest, tabId, { expectedAmountGhs: '14.37' });
            expect(rest.status).toBe(200);
            expect(rest.body.receipts).toHaveLength(1);
            expect(rest.body.receipts[0].onBehalf).toBe(false);
        });

        test('the business sees guests, shares and who paid for whom', async () => {
            const { r, host, guest, tabId } = await tableOfTwo();
            await befriend(host, guest);
            const v = await view(host, tabId);
            const hostShare = v.body.bill.shares.find((s) => s.person.id === host.id);
            asUser(host);
            const asked = await request(app).post(`/api/shared-bills/dine-in/${tabId}/ask-friend`).send({ friendUserId: guest.id, shareId: hostShare.id });
            asUser(guest);
            await request(app).post(`/api/shared-bills/requests/${asked.body.request.id}/pay`).set('Idempotency-Key', newKey()).send({});
            asUser(r.owner);
            const res = await request(app).get('/api/dine-in/tabs').query({ status: 'FINALIZED' });
            expect(res.status).toBe(200);
            const t = res.body.tabs.find((x) => x.id === tabId);
            expect(t.guests.map((g) => g.id)).toEqual([guest.id]);
            expect(t.sharedBillsEnabled).toBe(true);
            expect(t.sharedBill.payments[0]).toMatchObject({ onBehalf: true, paidBy: { id: guest.id }, paidFor: { id: host.id }, feeGhs: '0.26' });
        });
    });
});
