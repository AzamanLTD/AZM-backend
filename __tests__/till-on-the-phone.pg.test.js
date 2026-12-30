'use strict';

/**
 * What a till rings up appears on the customer's own phone by their own yes, and
 * the receipt is kept there, on real PostgreSQL through the real routes.
 */
let mockUuid = 0;
jest.mock('uuid', () => ({ v4: () => `live-${Date.now()}-${(mockUuid += 1)}` }));

const request = require('supertest');
const { openShopApp, unique } = require('./helpers/shopApp');
const { WRONG_BY_CASHIER } = require('../services/till/shoppingCode');
const { listOrdersForBusiness } = require('../services/businessOrderService');

const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const SIZES = [{ name: 'S' }, { name: 'M', priceDeltaGhs: '10.00' }];

run('the till on the customer\'s phone (PostgreSQL)', () => {
    let world; let db; let shop; let cashier; let manager; let ama; let rice; let tee;

    beforeAll(async () => {
        world = await openShopApp((app) => {
            const routes = require('../routes/tillLiveRoutes');
            app.use('/api/public', routes.publicRouter);
            app.use('/api/me', routes.customerRouter);
            app.use('/api/business-os/pos/live', routes.tillRouter);
            app.use('/api/business-os', require('../routes/businessOSPosRoutes'));
            app.use('/api/business-os', routes.salesRouter);
        });
        db = world.db;
        await db.$executeRawUnsafe('INSERT INTO "GlobalSettings" ("id", "updatedAt", "posCashTillEnabled") VALUES (1, now(), true) ON CONFLICT ("id") DO UPDATE SET "posCashTillEnabled" = true');
        shop = await world.shop({ pay: false });
        manager = await world.staff(shop.biz, ['orders.view', 'orders.manage', 'orders.refund']);
        rice = await world.product(shop.biz, { name: 'Rice', price: '20.00' });
        tee = await world.product(shop.biz, { name: 'Tee', price: '45.00', variants: SIZES });
    }, 120000);
    afterAll(async () => {
        await db?.shoppingCode.deleteMany();
        await db?.tillBasket.deleteMany();
        await db?.$executeRawUnsafe('UPDATE "GlobalSettings" SET "posCashTillEnabled" = false WHERE id = 1');
        await world?.close();
    }, 120000);
    beforeEach(async () => {
        // A cashier of their own for each test: wrong codes are counted for each.
        cashier = await world.staff(shop.biz, ['orders.manage']);
        ama = await world.user({ displayName: 'Ama Serwaa Mensah', profilePictureUrl: 'https://x.test/ama.jpg' });
        await db.$executeRaw`DELETE FROM "AttemptLimit" WHERE "key" LIKE 'till-%'`;
        world.emitted.length = 0; world.notices.length = 0;
    });

    const code = async (who = ama) => (await world.call(who, 'post', '/me/shopping-code')).body;
    const connect = (shown, who = cashier, more = {}) => world.call(who, 'post', '/business-os/pos/live', { code: shown, ...more });
    const items = (...list) => list.map(([product, quantity, variants]) => ({ productId: product.id, quantity, ...(variants ? { variants } : {}) }));
    const ring = (basket, change, list, who = cashier) => world.call(who, 'put', `/business-os/pos/live/${basket.id}`, { change, items: items(...list) });
    const phone = (basket, what = '', who = ama) => (what ? world.call(who, 'post', `/me/till-baskets/${basket.id}/${what}`) : world.call(who, 'get', `/me/till-baskets/${basket.id}`));
    const sell = (list, more = {}, who = cashier) => world.call(who, 'post', '/business-os/pos/order', { items: items(...list), cashGiven: '500.00', idempotencyKey: unique(), ...more });
    const told = (user, event) => world.emitted.filter((one) => one.room === `user_${user.id}` && one.event === event).map((one) => one.payload.basket || one.payload);
    const joined = async () => (await connect((await code()).code)).body.basket;

    test('the code shown puts the basket on the phone, item by item, with the till\'s own total', async () => {
        const shown = await code();
        expect(shown.code).toMatch(/^\d{6}$/);
        expect(shown.qr).toMatch(/^azaman:\/\/shop\/[\w-]{32}$/);
        // Neither can be read from the table.
        expect(JSON.stringify(await db.shoppingCode.findUnique({ where: { userId: ama.id } }))).not.toMatch(new RegExp(`${shown.code}"|${shown.qr.slice(14)}`));

        const { status, body: { basket } } = await connect(shown.qr);
        expect(status).toBe(200);
        expect(basket).toMatchObject({ status: 'LIVE', connectedBy: 'CODE', customer: { name: 'Ama', pictureUrl: 'https://x.test/ama.jpg' }, lines: [], totalGhs: null });
        // The till learns a first name and a picture, and nothing to find the person by.
        const learnt = JSON.stringify(basket);
        for (const secret of [ama.email, ama.username, ama.azamanId, 'Mensah', `"${ama.id}"`]) if (secret) expect(learnt).not.toContain(secret);

        const first = await ring(basket, 1, [[rice, 1]]);
        expect(first.body).toMatchObject({ stale: false, basket: { revision: 1, totalGhs: '20.00' } });
        const second = await ring(basket, 2, [[rice, 3], [tee, 1, { Size: 'M' }]]);
        expect(second.body.basket).toMatchObject({ subtotalGhs: '115.00', totalGhs: '115.00', lines: [{ name: 'Rice', quantity: 3, unitPrice: '20.00', lineTotal: '60.00' }, { quantity: 1, unitPrice: '55.00', variants: { Size: 'M' } }] });

        const seen = told(ama, 'till_basket_changed');
        expect(seen.map((one) => [one.revision, one.totalGhs])).toEqual([[0, null], [1, '20.00'], [2, '115.00']]);
        expect(seen.at(-1)).toMatchObject({ shop: { id: shop.biz.id, name: shop.biz.businessName }, lines: second.body.basket.lines });
        expect((await world.call(ama, 'get', '/me/till-baskets')).body.baskets).toMatchObject([{ id: basket.id, totalGhs: '115.00' }]);
        expect((await phone(basket)).body.basket.totalGhs).toBe('115.00');
        // Nothing was sold and nobody is told there was.
        expect(await db.businessOrder.count({ where: { businessProfileId: shop.biz.id, items: { some: { productId: tee.id } } } })).toBe(0);
    });

    test('a code basket, its updates and its receipt belong to the original outlet', async () => {
        const { biz, places: [first, second] } = await world.shop({ pay: false, branches: 2 });
        const clerk = await world.staff(biz, []);
        const item = await world.product(biz, { name: 'Tea', price: '5.00', stockQty: 2 });
        const employee = await db.businessEmployee.findUnique({
            where: { businessProfileId_userId: { businessProfileId: biz.id, userId: clerk.id } },
        });
        const role = await db.businessRole.create({ data: {
            businessProfileId: biz.id, key: unique(), label: 'Cashier', permissions: ['orders.manage'],
        } });
        const assign = locationId => db.employeeRoleAssignment.create({ data: {
            businessProfileId: biz.id, employeeId: employee.id, roleId: role.id, locationId,
        } });
        const original = await assign(first.id);
        const shown = (await code()).code;
        expect((await connect(shown, clerk, { locationId: second.id })).status).toBe(403);
        const { basket } = (await connect(shown, clerk, { locationId: first.id }).expect(200)).body;
        await ring(basket, 1, [[item, 1]], clerk).expect(200);
        await assign(second.id);
        const sale = locationId => sell([[item, 1]], { locationId, liveBasketId: basket.id }, clerk);
        const wrong = await sale(second.id);
        expect(wrong.body.code).toBe('WRONG_BRANCH');
        expect(await world.stock(item)).toBe(2);
        const { order } = (await sale(first.id).expect(201)).body;
        const receipt = () => world.call(clerk, 'get', '/business-os/pos/orders/' + order.id + '/receipt');
        await receipt().expect(200);
        await db.employeeRoleAssignment.delete({ where: { id: original.id } });
        await receipt().expect(403);
        await ring(basket, 2, [[item, 2]], clerk).expect(403);
        expect(await world.stock(item)).toBe(1);
    });

    test('what is taken off is said to be taken off, and comes back when it is rung up again', async () => {
        const basket = await joined();
        await ring(basket, 1, [[rice, 3], [tee, 1, { Size: 'M' }]]);
        const less = (await ring(basket, 2, [[rice, 1]])).body.basket;
        expect(less.totalGhs).toBe('20.00');
        expect(less.takenOff).toEqual(expect.arrayContaining([{ name: 'Rice', quantity: 2 }, { name: expect.stringContaining('Tee'), quantity: 1 }]));
        expect((await ring(basket, 3, [[rice, 2]])).body.basket.takenOff).toEqual(expect.arrayContaining([{ name: 'Rice', quantity: 1 }]));
        const { takenOff } = (await ring(basket, 4, [[rice, 5], [tee, 1, { Size: 'M' }]])).body.basket;
        expect(takenOff).toEqual([]);
        // An empty till is an empty basket, not a closed one.
        expect((await ring(basket, 5, [])).body.basket).toMatchObject({ status: 'LIVE', lines: [], totalGhs: '0.00' });
    });

    test('a message that arrives late changes nothing, and what cannot be priced leaves the basket as it was', async () => {
        const basket = await joined();
        await ring(basket, 5, [[rice, 2]]);
        expect((await ring(basket, 4, [[rice, 9]])).body).toMatchObject({ stale: true, basket: { revision: 5, totalGhs: '40.00' } });
        const both = await Promise.all([ring(basket, 6, [[rice, 6]]), ring(basket, 7, [[rice, 7]])]);
        expect(both.map((one) => one.status)).toEqual([200, 200]);
        expect((await phone(basket)).body.basket).toMatchObject({ revision: 7, totalGhs: '140.00' });

        const bare = await world.product(shop.biz, { price: null });
        expect((await ring(basket, 8, [[bare, 1]])).body.code).toBe('GHS_PRICE_UNAVAILABLE');
        expect((await ring(basket, 8, [[tee, 1]])).body.code).toBe('INVALID_PRODUCT_OPTIONS');
        expect((await phone(basket)).body.basket.totalGhs).toBe('140.00');
        expect((await world.call(cashier, 'put', `/business-os/pos/live/${basket.id}`, { items: [] })).body.code).toBe('CHANGE_REQUIRED');
    });

    test('a code works once, for a few minutes, and a new one ends the old one', async () => {
        const old = await code();
        const fresh = await code();
        expect((await connect(old.code)).body.code).toBe('CODE_NOT_FOUND');
        const first = await connect(fresh.code);
        expect(first.status).toBe(200);
        // The same till asks again because the answer got lost; another till is refused.
        expect((await connect(fresh.code)).body.basket.id).toBe(first.body.basket.id);
        const other = await world.staff(shop.biz, ['orders.manage']);
        expect((await connect(fresh.code, other)).body.code).toBe('CODE_USED');

        const late = await code();
        await db.shoppingCode.update({ where: { userId: ama.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
        expect((await connect(late.qr)).body.code).toBe('CODE_NOT_FOUND');
    });

    test('two tills reading one code at once: one of them gets the customer', async () => {
        const shown = await code();
        const tills = await Promise.all([1, 2, 3].map(() => world.staff(shop.biz, ['orders.manage'])));
        const answers = await Promise.all(tills.map((who) => connect(shown.code, who)));
        expect(answers.map((one) => one.status).sort()).toEqual([200, 409, 409]);
        expect(await db.tillBasket.count({ where: { customerId: ama.id } })).toBe(1);
    });

    test('guessing codes stops, and a code of one\'s own does not give the tries back', async () => {
        const { code: right } = await code();
        const wrong = right === '000001' ? '000002' : '000001';
        await db.shoppingCode.deleteMany({ where: { userId: { not: ama.id } } });
        for (let i = 0; i < WRONG_BY_CASHIER - 1; i += 1) expect((await connect(wrong)).status).toBe(404);
        expect((await connect(right)).status).toBe(200);
        expect((await connect(wrong)).status).toBe(404);
        const stopped = await connect((await code()).code);
        expect([stopped.status, stopped.body.code]).toEqual([429, 'TOO_MANY_CODES']);
        // The till next to it goes on.
        expect((await connect((await code()).code, manager)).status).toBe(200);
    });

    describe('last four at a beacon till', () => {
        let locationId; let session;
        const offer = (visit = session, enabled = true, user = ama) =>
            world.call(user, 'post', '/me/till-baskets/nearby', { sessionId: visit.id, enabled });
        const read = () => world.call(ama, 'get', `/me/till-baskets/nearby?sessionId=${session.id}`);
        const requestBasket = (who = cashier) => connect('0007', who, { locationId });

        async function visit(user, branch) {
            await db.user.update({ where: { id: user.id }, data: { azamanId: `AZM-${String(user.id).padStart(5, '0').slice(-5)}0007` } });
            const place = { locationId: branch, businessProfileId: shop.biz.id };
            const ibeaconUuid = require('node:crypto').randomBytes(16).toString('hex');
            const beaconKey = `IBEACON:${ibeaconUuid}:11:42`;
            await db.presenceBeacon.create({ data: { ...place, label: 'Counter', frameType: 'IBEACON', beaconKey, ibeaconUuid, major: 11, minor: 42 } });
            await db.presencePreference.create({ data: { userId: user.id, nearbyDiscovery: true, shareWithVenue: false, consentVersion: 1 } });
            const presence = require('../services/presence/presenceService');
            const { challengeId, nonce } = await presence.issueChallenge(db, user.id);
            const resolved = await presence.resolve(db, user.id, { challengeId, nonce,
                observations: [{ beaconKey, rssiBucket: 'STRONG', sampleCount: 4, observedAt: new Date().toISOString() }],
            });
            expect(resolved.session).toMatchObject({ role: 'CUSTOMER', method: 'BEACON', locationId: branch });
            return resolved.session;
        }

        beforeEach(async () => {
            locationId = shop.places[0].id;
            await db.$executeRaw`UPDATE "GlobalSettings" SET "presenceEnabled" = true WHERE id = 1`;
            session = await visit(ama, locationId);
        });
        afterEach(async () => {
            await db.$executeRaw`UPDATE "GlobalSettings" SET "presenceEnabled" = false WHERE id = 1`;
            await db.presenceSession.deleteMany({ where: { businessProfileId: shop.biz.id } });
        });

        test('a grant, a choice on the right phone, live prices and one kept receipt', async () => {
            expect((await read()).body.nearby.enabled).toBe(false);
            expect((await requestBasket()).body.code).toBe('NEARBY_UNAVAILABLE');
            expect((await offer(session, true, manager)).status).toBe(409);
            const result = await offer();
            expect(result.body).toMatchObject({ nearby: { sessionId: session.id, enabled: true, lastFour: '0007' } });
            expect(Date.parse(result.body.nearby.expiresAt)).toBeLessThanOrEqual(Date.now() + 300000);
            expect((await read()).body).toEqual(result.body);
            expect((await connect('0007')).body.code).toBe('BRANCH_REQUIRED');
            const { body } = await requestBasket();
            expect(body).toMatchObject({ basket: { customer: null, connectedBy: 'PRESENCE', status: 'ASKING', locationId } });
            const { basket } = body;
            await ring(basket, 1, [[rice, 1]]);
            expect((await phone(basket)).body.basket).toMatchObject({ locationId, lines: [], totalGhs: null });
            expect((await phone(basket, 'yes', manager)).status).toBe(404);
            expect((await phone(basket, 'yes')).body.basket).toMatchObject({ status: 'LIVE', totalGhs: '20.00' });
            expect(told(cashier, 'till_customer_changed').at(-1).customer.name).toBe('Ama');
            expect((await read()).body.nearby.enabled).toBe(false);
            expect((await requestBasket()).status).toBe(409);
            await ring(basket, 2, [[rice, 2]]);
            expect(told(ama, 'till_basket_changed').at(-1).totalGhs).toBe('40.00');
            const sold = await sell([[rice, 2]], { locationId, liveBasketId: basket.id });
            expect(sold.body).toMatchObject({ success: true });
            expect((await world.call(ama, 'get', '/me/till-receipts')).body.receipts).toMatchObject([{ orderId: sold.body.order.id, total: '40.00' }]);
        });

        test('collisions contact nobody and another outlet is excluded', async () => {
            const other = await world.user();
            const second = await visit(other, locationId);
            await offer();
            await offer(second, true, other);
            expect((await requestBasket()).body.code).toBe('NEARBY_UNAVAILABLE');
            expect(world.notices).toHaveLength(0);
            await offer(second, false, other);
            const branch = await db.businessLocation.create({ data: { businessProfileId: shop.biz.id, label: 'Second', address: 'Tema' } });
            try {
                const user = await world.user();
                expect((await offer(await visit(user, branch.id), true, user)).status).toBe(200);
                const { body: { basket } } = await requestBasket();
                expect(basket.status).toBe('ASKING');
                expect((await phone(basket, 'yes')).status).toBe(200);
                expect((await sell([[rice, 1]], { locationId: branch.id, liveBasketId: basket.id })).body.code).toBe('WRONG_BRANCH');
                expect((await phone(basket)).body.basket.status).toBe('LIVE');
            } finally {
                await db.businessLocation.delete({ where: { id: branch.id } });
            }
        });

        test('only one till can ask and withdrawal closes the request even after rollout is paused', async () => {
            await offer();
            const results = await Promise.all([requestBasket(), requestBasket(manager)]);
            expect(results.map(r => r.status).sort()).toEqual([200, 409]);
            expect(world.notices).toHaveLength(1);
            const basket = results.find(r => r.status === 200).body.basket;
            await db.$executeRaw`UPDATE "GlobalSettings" SET "presenceEnabled" = false WHERE id = 1`;
            expect((await phone(basket, 'yes')).status).toBe(409);
            expect((await offer(session, false)).body.nearby.enabled).toBe(false);
            expect((await phone(basket)).body.basket.status).toBe('CLOSED');
        });

        test.each([{ method: 'GPS' }, { role: 'STAFF' }, { endedAt: new Date() }, { expiresAt: new Date(0) }])(
            'an ineligible visit cannot grant visibility %j', async data => {
                await db.presenceSession.update({ where: { id: session.id }, data });
                expect((await offer()).body.code).toBe('NEARBY_UNAVAILABLE');
            });

        test('a timed out offer, a retired beacon and a cashier without rights cannot contact a person', async () => {
            await offer();
            const observer = await world.staff(shop.biz, ['orders.view']);
            expect((await requestBasket(observer)).status).toBe(403);
            await db.$executeRaw`UPDATE "TillNearby" SET "expiresAt" = now() WHERE "sessionId" = ${session.id}`;
            expect((await requestBasket()).body.code).toBe('NEARBY_UNAVAILABLE');
            await offer();
            await db.presenceBeacon.updateMany({ where: { locationId }, data: { retiredAt: new Date() } });
            expect((await requestBasket()).body.code).toBe('NEARBY_UNAVAILABLE');
            expect(world.notices).toHaveLength(0);
        });

        test('revoking discovery prevents approval of an earlier request', async () => {
            await offer();
            const { body: { basket } } = await requestBasket();
            await db.presencePreference.update({ where: { userId: ama.id }, data: { nearbyDiscovery: false } });
            expect((await phone(basket, 'yes')).body.code).toBe('NEARBY_UNAVAILABLE');
            expect(told(cashier, 'till_customer_changed')).toHaveLength(0);
        });
    });

    test('an Azaman number only asks; the till learns nothing and sees nobody until the yes', async () => {
        await db.user.update({ where: { id: ama.id }, data: { azamanId: 'AZM-482719365' } });
        const nobody = (await connect('AZM-000000001')).body.basket;
        const { body: { basket } } = await connect('azaman://id/AZM-482719365');
        // The same answer either way.
        const same = ({ id, expiresAt, ...rest }) => rest;
        expect(same(basket)).toEqual(same(nobody));
        expect(basket).toMatchObject({ status: 'ASKING', customer: null });

        expect(world.notices).toMatchObject([{ userId: ama.id, title: `${shop.biz.businessName} wants to show you your basket`, actionPayload: { route: '/till-basket', basketId: basket.id } }]);
        await ring(basket, 1, [[rice, 2]]);
        // It may be somebody else's shopping: only who is asking is said.
        expect((await phone(basket)).body.basket).toMatchObject({ status: 'ASKING', shop: { name: shop.biz.businessName }, lines: [], totalGhs: null });

        const yes = await phone(basket, 'yes');
        expect(yes.body.basket).toMatchObject({ status: 'LIVE', totalGhs: '40.00' });
        expect(told(cashier, 'till_customer_changed').at(-1)).toMatchObject({ id: basket.id, status: 'LIVE', customer: { name: 'Ama' } });
        expect((await phone(basket, 'yes', await world.user())).status).toBe(404);
    });

    test('one shop cannot keep ringing somebody\'s phone', async () => {
        await db.user.update({ where: { id: ama.id }, data: { azamanId: 'AZM-482719366' } });
        for (let i = 0; i < 6; i += 1) expect((await connect('AZM-482719366')).status).toBe(200);
        expect(world.notices).toHaveLength(3);
    });

    test('an asked customer who does not answer: the sale is nobody\'s, and the yes comes too late', async () => {
        await db.user.update({ where: { id: ama.id }, data: { azamanId: 'AZM-482719367' } });
        const { basket } = (await connect('AZM-482719367')).body;
        const sold = await sell([[rice, 1]], { liveBasketId: basket.id });
        expect([sold.status, sold.body.receipt.kept]).toEqual([201, false]);
        expect((await phone(basket, 'yes')).body.code).toBe('BASKET_CLOSED');
        expect((await world.call(ama, 'get', '/me/till-receipts')).body.receipts).toEqual([]);
    });

    test('paid: the basket turns into the receipt and stays there, and the sale has no customer', async () => {
        await db.businessTaxPreset.create({ data: { businessProfileId: shop.biz.id, name: 'VAT', type: 'PERCENTAGE', value: '10', isDefault: true } });
        const basket = await joined();
        const rung = (await ring(basket, 1, [[rice, 2], [tee, 1, { Size: 'M' }]])).body.basket;
        expect(rung).toMatchObject({ subtotalGhs: '95.00', taxGhs: '9.50', totalGhs: '104.50', taxLines: [{ name: 'VAT', amount: '9.50' }] });
        const key = unique();
        const sold = await sell([[rice, 2], [tee, 1, { Size: 'M' }]], { liveBasketId: basket.id, idempotencyKey: key });
        expect(sold.body).toMatchObject({ computedGrand: '104.50', receipt: { kept: true, url: expect.stringMatching(/^https:\/\/azaman\.tech\/r\/[\w-]{24}$/) } });
        // Asked twice, sold once, the same receipt.
        const again = await sell([[rice, 2], [tee, 1, { Size: 'M' }]], { liveBasketId: basket.id, idempotencyKey: key });
        expect(again.body).toMatchObject({ duplicate: true, receipt: sold.body.receipt });
        await db.businessTaxPreset.deleteMany({ where: { businessProfileId: shop.biz.id } });

        const { order } = sold.body;
        expect(await db.businessOrder.findUnique({ where: { id: order.id } })).toMatchObject({ customerId: null, status: 'COMPLETED' });
        expect(told(ama, 'till_basket_changed').at(-1)).toMatchObject({ status: 'DONE', orderId: order.id });
        expect(world.notices).toMatchObject([{ userId: ama.id, title: `Your receipt from ${shop.biz.businessName}`, actionPayload: { route: '/till-receipt', orderId: order.id } }]);
        // A locked phone shows no amount.
        expect(`${world.notices[0].title}${world.notices[0].body}`).not.toMatch(/104|GHS|cedi/i);

        const { receipts } = (await world.call(ama, 'get', '/me/till-receipts')).body;
        expect(receipts).toMatchObject([{ orderId: order.id, status: 'PAID', total: '104.50', number: order.orderRef, lineCount: 2, shop: { name: shop.biz.businessName } }]);
        const { receipt } = (await world.call(ama, 'get', `/me/till-receipts/${order.id}`)).body;
        expect(receipt).toMatchObject({
            subtotal: '95.00', tax: '9.50', total: '104.50', cashGiven: '500.00', change: '395.50', paidWith: 'CASH', takenBack: null, keptBy: 'CODE',
            taxLines: [{ name: 'VAT', amount: '9.50' }], branch: { label: 'Branch 1', address: 'Accra' }, lines: [{ name: 'Rice', quantity: 2, lineTotal: '40.00' }, { quantity: 1, lineTotal: '55.00' }],
        });
        expect((await world.call(await world.user(), 'get', `/me/till-receipts/${order.id}`)).status).toBe(404);
        expect((await phone(basket, 'not-mine')).body.code).toBe('BASKET_DONE');

        // The shop's own list names them; a receipt somebody scanned later does not.
        const scanned = (await sell([[rice, 1]])).body;
        await world.call(ama, 'post', '/me/till-receipts/keep', { link: scanned.receipt.url });
        const { orders } = await listOrdersForBusiness(db, { businessProfileId: shop.biz.id, limit: 50 });
        const named = (id) => orders.find((one) => one.id === id).tillCustomer;
        expect([named(order.id), named(scanned.order.id)]).toEqual([{ name: 'Ama', pictureUrl: 'https://x.test/ama.jpg' }, undefined]);
        expect(orders.find((one) => one.id === order.id).customerId).toBeNull();
    });

    test('"Not mine" lets go at once, and the sale after it is nobody\'s', async () => {
        const basket = await joined();
        await ring(basket, 1, [[rice, 1]]);
        expect((await phone(basket, 'not-mine')).body.basket).toMatchObject({ status: 'CLOSED', closedBy: 'CUSTOMER', lines: [] });
        expect(told(cashier, 'till_customer_changed').at(-1)).toMatchObject({ status: 'CLOSED', closedBy: 'CUSTOMER', customer: null });
        const more = await ring(basket, 2, [[rice, 2]]);
        expect([more.status, more.body.code, more.body.basket.customer]).toEqual([409, 'BASKET_CLOSED', null]);
        const sold = await sell([[rice, 2]], { liveBasketId: basket.id });
        expect([sold.status, sold.body.receipt.kept]).toEqual([201, false]);
        expect(world.notices).toEqual([]);
    });

    test('"Not mine" in the middle of the sale: it is either the customer\'s or nobody\'s, never half', async () => {
        for (let i = 0; i < 6; i += 1) {
            const basket = await joined();
            const [sold, no] = await Promise.all([sell([[rice, 1]], { liveBasketId: basket.id }), phone(basket, 'not-mine')]);
            expect(sold.status).toBe(201);
            const row = await db.tillBasket.findUnique({ where: { id: basket.id } });
            const held = await db.tillReceipt.findUnique({ where: { orderId: sold.body.order.id } });
            const kept = row.status === 'DONE';
            expect([held.customerId, sold.body.receipt.kept, no.status]).toEqual(kept ? [ama.id, true, 409] : [null, false, 200]);
        }
    });

    test('nobody else reaches a basket, and nobody rings up their own shopping', async () => {
        const basket = await joined();
        const other = await world.shop({ pay: false });
        const next = await world.staff(shop.biz, ['orders.manage']);
        for (const who of [next, other.owner]) {
            expect((await ring(basket, 1, [[rice, 1]], who)).status).toBe(404);
            expect((await world.call(who, 'get', `/business-os/pos/live/${basket.id}`)).status).toBe(404);
            expect((await world.call(who, 'post', `/business-os/pos/live/${basket.id}/let-go`)).status).toBe(404);
        }
        // Named in a sale by somebody else, it is not theirs to give away.
        const theirs = await sell([[rice, 1]], { liveBasketId: basket.id }, next);
        expect([theirs.status, theirs.body.receipt.kept]).toEqual([201, false]);
        expect((await phone(basket)).body.basket.status).toBe('LIVE');
        expect((await phone(basket, '', await world.user())).status).toBe(404);

        expect((await connect((await code(cashier)).code)).body.code).toBe('OWN_ACCOUNT');
        expect((await connect((await code()).code, await world.staff(shop.biz, ['orders.view']))).status).toBe(403);
        expect((await connect((await code()).code, cashier, { locationId: other.places[0].id })).body.code).toBe('BRANCH_NOT_FOUND');
        expect((await connect('hello')).body.code).toBe('CODE_NOT_READ');
        // Nor may a cashier name the customer themselves.
        expect((await sell([[rice, 1]], { customerId: ama.id })).status).toBe(400);
    });

    test('a basket nobody finished closes by itself', async () => {
        const basket = await joined();
        await db.tillBasket.update({ where: { id: basket.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
        expect((await phone(basket)).body.basket).toMatchObject({ status: 'CLOSED', closedBy: 'TIME', lines: [] });
        expect((await world.call(ama, 'get', '/me/till-baskets')).body.baskets).toEqual([]);
        expect((await ring(basket, 1, [[rice, 1]])).body.code).toBe('BASKET_CLOSED');
        expect((await sell([[rice, 1]], { liveBasketId: basket.id })).body.receipt.kept).toBe(false);
        // The till can let the customer go too.
        const next = await joined();
        expect((await world.call(cashier, 'post', `/business-os/pos/live/${next.id}/let-go`)).body.basket).toMatchObject({ status: 'CLOSED', closedBy: 'SHOP', customer: null });
        expect(told(ama, 'till_basket_changed').at(-1)).toMatchObject({ id: next.id, status: 'CLOSED', closedBy: 'SHOP' });
    });

    test('any sale has a receipt to scan: anybody reads it, the first one keeps it, and it can be put away', async () => {
        const { order, receipt } = (await sell([[rice, 2]])).body;
        const open = (link) => request(world.app).get(`/api/public/receipts/${link.split('/').pop()}`);
        const read = await open(receipt.url);
        expect(read.status).toBe(200);
        expect(read.body.receipt).toMatchObject({ number: order.orderRef, total: '40.00', kept: false, status: 'PAID' });
        expect(read.headers['x-robots-tag']).toBe('noindex');
        expect(JSON.stringify(read.body)).not.toMatch(/customer|cashier|stock/i);
        expect((await open(`${'A'.repeat(24)}`)).status).toBe(404);

        const kofi = await world.user();
        const keep = (who) => world.call(who, 'post', '/me/till-receipts/keep', { link: receipt.url });
        const answers = await Promise.all([keep(ama), keep(kofi)]);
        expect(answers.map((one) => one.status).sort()).toEqual([200, 409]);
        const [first, second] = answers[0].status === 200 ? [ama, kofi] : [kofi, ama];
        expect((await keep(first)).body.receipt).toMatchObject({ orderId: order.id, keptBy: 'SCANNED' });
        // The shop is not told who scanned it.
        const seen = (await world.call(manager, 'get', `/business-os/pos/orders/${order.id}/receipt`)).body.receipt;
        expect(seen).toEqual({ url: receipt.url, kept: true });
        expect((await world.call((await world.shop({ pay: false })).owner, 'get', `/business-os/pos/orders/${order.id}/receipt`)).status).toBe(404);

        expect((await world.call(first, 'delete', `/me/till-receipts/${order.id}`)).status).toBe(200);
        expect((await world.call(first, 'get', '/me/till-receipts')).body.receipts).toEqual([]);
        expect((await keep(second)).status).toBe(200);
    });

    test('a sale taken back says so on the receipt that was kept', async () => {
        const basket = await joined();
        const { order } = (await sell([[rice, 2]], { liveBasketId: basket.id })).body;
        world.notices.length = 0;
        expect((await world.call(manager, 'post', `/business-os/pos/orders/${order.id}/undo`, { reason: 'Rude customer' })).status).toBe(200);
        const { receipt } = (await world.call(ama, 'get', `/me/till-receipts/${order.id}`)).body;
        expect(receipt).toMatchObject({ status: 'TAKEN_BACK', total: '40.00', takenBack: { amount: '40.00' } });
        // What the shop wrote for itself stays with the shop.
        expect(JSON.stringify(receipt)).not.toContain('Rude');
        expect(told(ama, 'till_receipt_changed')).toEqual([{ orderId: order.id, status: 'TAKEN_BACK' }]);
        expect(world.notices).toMatchObject([{ userId: ama.id, body: 'Your receipt says so now.' }]);
    });

    test('receipts come newest first, a page at a time, and are found by shop or number', async () => {
        const kofi = await world.user();
        const made = [];
        for (let i = 0; i < 22; i += 1) {
            const { order, receipt } = (await sell([[rice, 1]])).body;
            await world.call(kofi, 'post', '/me/till-receipts/keep', { link: receipt.url });
            made.unshift(order.id);
        }
        const page = async (query = '') => (await world.call(kofi, 'get', `/me/till-receipts${query}`)).body;
        const one = await page();
        const two = await page(`?before=${one.next}`);
        expect([...one.receipts, ...two.receipts].map((r) => r.orderId)).toEqual(made);
        expect([one.receipts.length, two.next]).toEqual([20, null]);
        expect((await page(`?q=${two.receipts[0].number}`)).receipts.map((r) => r.orderId)).toEqual([two.receipts[0].orderId]);
        expect((await page(`?q=${encodeURIComponent(shop.biz.businessName.slice(0, 6).toLowerCase())}`)).receipts).toHaveLength(20);
        expect((await page('?q=nothing-like-this')).receipts).toEqual([]);
        expect((await world.call(kofi, 'get', '/me/till-receipts?before=zz')).status).toBe(400);
    });

    describe('while the till is closed to everybody', () => {
        const { setTestingMark } = require('../services/testingBusiness');
        const { testingBusinessMoney } = require('../middleware/testingBusinessMoney');
        const setTill = (open) => db.$executeRaw`UPDATE "GlobalSettings" SET "posCashTillEnabled" = ${open} WHERE id = 1`;
        let test1; let seller; let bread;
        beforeAll(async () => {
            await setTill(false);
            test1 = await world.shop({ pay: false });
            await db.businessProfile.update({ where: { id: test1.biz.id }, data: { isTesting: true, kybStatus: 'UNVERIFIED', isVerified: false } });
            seller = await world.staff(test1.biz, ['orders.view', 'orders.manage']);
            bread = await world.product(test1.biz, { name: 'Bread', price: '18.00' });
        }, 60000);
        afterAll(() => setTill(true));
        const codes = async (who) => (await world.call(who, 'get', '/me/till-baskets')).body.codes;
        const settlement = async (who) => (await world.call(who, 'get', '/business-os/pos/settlement')).body;

        test('a testing business sells, and everything about it says it is a test', async () => {
            expect(await settlement(seller)).toMatchObject({ available: true, currency: 'GHS', methods: ['CASH'], testing: true });
            const basket = (await connect((await code()).code, seller)).body.basket;
            await ring(basket, 1, [[bread, 2]], seller);
            expect((await phone(basket)).body.basket).toMatchObject({ totalGhs: '36.00', shop: { id: test1.biz.id, isTesting: true } });
            const sold = await sell([[bread, 2]], { liveBasketId: basket.id }, seller);
            expect(sold.body).toMatchObject({ computedGrand: '36.00', receipt: { kept: true } });
            const { receipt } = (await world.call(ama, 'get', `/me/till-receipts/${sold.body.order.id}`)).body;
            expect(receipt.shop).toMatchObject({ isTesting: true });
            expect((await world.call(ama, 'get', '/me/till-receipts')).body.receipts[0].shop.isTesting).toBe(true);
            const entry = await db.businessLedgerEntry.findFirst({ where: { businessProfileId: test1.biz.id, sourceId: sold.body.order.id } });
            expect(entry.metadata).toMatchObject({ testing: true });
            // Real takings are never made of tests.
            await expect(setTestingMark(db, { bizId: test1.biz.bizId, testing: false, actor: test1.owner }))
                .rejects.toMatchObject({ status: 409, code: 'BUSINESS_HAS_TEST_SALES' });
        });

        test('every other business is still refused and nothing is written', async () => {
            expect(await settlement(cashier)).toEqual({ success: true, available: false, currency: null, methods: [] });
            const before = await db.businessOrder.count({ where: { businessProfileId: shop.biz.id } });
            expect((await sell([[rice, 1]])).body.code).toBe('POS_SETTLEMENT_NOT_ENABLED');
            expect(await db.businessOrder.count({ where: { businessProfileId: shop.biz.id } })).toBe(before);
        });

        test('the shopping code is offered to whoever could use it, and to everybody once the till is open', async () => {
            expect(await Promise.all([seller, test1.owner, ama, cashier].map(codes))).toEqual([true, true, false, false]);
            await setTill(true);
            expect([await codes(ama), await settlement(cashier)]).toMatchObject([true, { available: true }]);
            expect((await settlement(cashier)).testing).toBeUndefined();
            await setTill(false);
        });

        test('cash passes the gate that keeps real money out of a testing business, and nothing else does', async () => {
            const app = require('express')();
            app.set('prisma', db);
            app.use(require('express').json());
            app.use('/api', testingBusinessMoney());
            app.use((req, res) => res.json({ passed: true }));
            const pay = (body) => request(app).post('/api/business-os/pos/order').set('Authorization', `Bearer ${world.token(seller)}`).send(body);
            for (const body of [{}, { paymentMethod: 'CASH' }, { paymentMethod: 'cash' }]) expect((await pay(body)).body).toEqual({ passed: true });
            for (const paymentMethod of ['MOMO', 'AZM', 'SPLIT']) expect((await pay({ paymentMethod })).body.code).toBe('TESTING_BUSINESS_NO_MONEY');
        });
    });
});
