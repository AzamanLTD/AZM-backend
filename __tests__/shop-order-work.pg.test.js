'use strict';

/**
 * What the person who packs an order sees, a wrong step taken back, and the branch
 * an order belongs to, on real PostgreSQL through the real routes.
 */
let mockUuid = 0;
jest.mock('uuid', () => ({ v4: () => `work-${Date.now()}-${(mockUuid += 1)}` }));

const { openShopApp } = require('./helpers/shopApp');

const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;

run('working on an order (PostgreSQL)', () => {
    let world; let db; let shop; let ama; let packer; let other; let osu; let tema;
    beforeAll(async () => {
        world = await openShopApp((app) => {
            app.use('/api/external-payments', require('../routes/externalPaymentRoutes'));
            app.use('/api/storefront', require('../routes/storefrontCheckoutIntegrityRoutes'));
            app.use('/api/storefront', require('../routes/storefrontRoutes'));
            app.use('/api/storefront', require('../routes/shopFulfilmentRoutes').publicRouter);
            app.use('/api/business-os', require('../routes/shopFulfilmentRoutes').staffRouter);
            app.use('/api/me', require('../routes/shopFulfilmentRoutes').customerRouter);
        });
        db = world.db;
        shop = await world.shop({ branches: 2 });
        [osu, tema] = shop.places;
        other = await world.shop();
        ama = await world.user({ displayName: 'Ama' });
        packer = await world.staff(shop.biz, ['orders.manage']);
        await db.user.update({ where: { id: packer.id }, data: { displayName: 'Kojo' } });
    }, 120000);
    afterAll(() => world?.close(), 120000);
    beforeEach(async () => { await world.settle(); world.forget(); });

    const post = (order, path, body, who = packer) => world.call(who, 'post', `/business-os/shop/orders/${order.id}${path}`, body);
    const stage = (order, to) => post(order, '/stage', { stage: to });
    const back = (order, from, who) => post(order, '/stage/back', { from }, who);
    const see = async (order, who = packer) => (await world.call(who, 'get', `/business-os/shop/orders/${order.id}`)).body.order;
    const mine = async (order) => (await world.call(ama, 'get', `/me/shop-orders/${order.id}`)).body.order;
    const buy = async (products, more) => (await world.buy(ama, shop.biz, products, more)).order;
    const toAma = (title) => world.notices.filter((one) => one.userId === ama.id && one.title === title);

    test('pictures, sizes, the note, the branch, and the payment in one word', async () => {
        const tee = await world.product(shop.biz, { name: 'Tee', imageUrls: ['https://pics.test/tee.jpg'], variants: [{ name: 'S' }, { name: 'M' }], modifierGroups: [{ name: 'Extras', maxSelection: 2, options: [{ name: 'Bag' }, { name: 'Card' }] }] });
        const order = await buy([[tee, 2, { Size: 'M', Extras: ['Bag', 'Card'] }]], { customerNotes: 'Please wrap it', locationId: osu.id });
        const seen = await see(order);
        expect(seen).toMatchObject({
            customerNotes: 'Please wrap it', fulfilment: 'PICKUP', paymentState: 'NOT_PAID', cancelled: null,
            branch: { id: osu.id, label: 'Branch 1', address: 'Accra' }, branchNeeded: false, canStepBack: false,
            items: [{ quantity: 2, imageUrl: 'https://pics.test/tee.jpg', options: [{ name: 'Size', value: 'M' }, { name: 'Extras', value: 'Bag, Card' }] }],
        });
        await world.accept(shop.owner, order);
        const now = await world.payment(ama, order);
        await world.call(ama, 'post', `/external-payments/bills/ORDER/${order.id}/proof/details`, { version: now.version, revision: now.details.revision, amount: '90.00', transactionId: '40012345678', readBy: 'TYPED' });
        expect((await see(order)).paymentState).toBe('PROOF_TO_CHECK');
        const sent = await world.payment(shop.owner, order);
        await world.call(shop.owner, 'post', `/external-payments/bills/ORDER/${order.id}/review`, { version: sent.version, type: 'CONFIRM', received: '90.00', checkedExternally: true });
        expect((await see(order)).paymentState).toBe('CONFIRMED');
        expect((await mine(order)).paymentState).toBe('CONFIRMED');
        expect((await world.call(other.owner, 'get', `/business-os/shop/orders/${order.id}`)).status).toBe(404);
    });

    test('accepting a new order opens payment and cannot be undone', async () => {
        const order = await buy([[await world.product(shop.biz), 1]], { locationId: osu.id });
        expect(await world.payment(ama, order)).toMatchObject({ details: null, blocked: { code: 'WAITING_FOR_SHOP' } });
        await world.accept(shop.owner, order);
        expect((await world.payment(ama, order)).details.revision).toBeTruthy();
        expect((await back(order, 'ACCEPTED')).body.code).toBe('PAYMENT_OPEN');
        expect(await see(order)).toMatchObject({ stage: 'ACCEPTED', canStepBack: false });
    });

    test('every step says when and by whom; a wrong one is taken back, one at a time, until hand-over', async () => {
        const order = await buy([[await world.product(shop.biz), 1]], { locationId: osu.id });
        // Older orders already had payment details before the shop started packing.
        await db.businessOrder.update({ where: { id: order.id }, data: { awaitingShop: false } });
        expect((await back(order, 'READY')).body.code).toBe('NOTHING_TO_TAKE_BACK');
        await stage(order, 'ACCEPTED');
        await stage(order, 'READY');
        await world.until(() => toAma('Ready to collect').length);

        // Tapped twice: one step, not two.
        const both = await Promise.all([back(order, 'READY'), back(order, 'READY')]);
        expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
        const seen = await see(order);
        expect(seen).toMatchObject({ stage: 'ACCEPTED', nextStages: ['PACKED', 'READY'], canStepBack: true, stageBefore: null });
        expect(seen.history.map((one) => [one.step, one.backTo, one.by.name])).toEqual([['ACCEPTED', null, 'Kojo'], ['READY', null, 'Kojo'], ['TAKEN_BACK', 'ACCEPTED', 'Kojo']]);
        expect(seen.steps.map((one) => [one.stage, one.done, Boolean(one.at)])).toEqual([['PLACED', true, true], ['ACCEPTED', true, true], ['PACKED', false, false], ['READY', false, false], ['HANDED_OVER', false, false]]);
        await world.until(() => toAma('Not ready yet').length);
        expect(toAma('Not ready yet')).toHaveLength(1);
        // The customer sees the steps, not who took them.
        const theirs = await mine(order);
        expect(theirs.steps[1].at).toBeTruthy();
        expect(JSON.stringify(theirs)).not.toContain('Kojo');

        expect((await back(order, 'ACCEPTED')).body.order).toMatchObject({ stage: null, canStepBack: false });
        await stage(order, 'PACKED');
        await world.pay(ama, shop.owner, order, '45.00');
        const { pickupCode } = await mine(order);
        const done = await post(order, '/handover', { code: pickupCode });
        expect(done.body.order).toMatchObject({ stage: 'HANDED_OVER', canStepBack: false });
        expect(done.body.order.history.at(-1)).toMatchObject({ step: 'HANDED_OVER', by: { id: packer.id } });
        expect((await back(order, 'HANDED_OVER')).body.code).toBe('ALREADY_HANDED_OVER');
        expect((await back(order, 'PACKED', await world.staff(shop.biz, ['orders.view']))).status).toBe(403);
    });

    test('a cancelled order says who cancelled it and why', async () => {
        const order = await buy([[await world.product(shop.biz), 1]], { locationId: osu.id });
        await post(order, '/cancel', { reason: 'Out of cloth' });
        expect((await see(order)).cancelled).toMatchObject({ by: 'SHOP', reason: 'Out of cloth' });
        expect((await mine(order)).cancelled).toMatchObject({ by: 'SHOP', reason: 'Out of cloth' });
    });

    describe('the branch', () => {
        test('the customer is asked when there are several, and chooses one that has the goods', async () => {
            const { body } = await world.call(ama, 'get', `/storefront/${shop.biz.id}/fulfilment-options`);
            expect(body).toMatchObject({ askBranch: true, branches: [{ id: osu.id, label: 'Branch 1', address: 'Accra' }, { id: tema.id }] });
            expect((await world.call(ama, 'get', `/storefront/${other.biz.id}/fulfilment-options`)).body.askBranch).toBe(false);
            const anywhere = await world.product(shop.biz);
            const inTema = await world.product(shop.biz, { name: 'Hat', locationId: tema.id });
            expect((await world.buy(ama, shop.biz, [[anywhere, 1]], { locationId: other.places[0].id })).code).toBe('BRANCH_NOT_FOUND');
            expect((await world.buy(ama, shop.biz, [[anywhere, 1], [inTema, 1]], { locationId: osu.id })).code).toBe('NOT_AT_THIS_BRANCH');
            // Kept at one branch: nothing to ask. One branch only: that one.
            expect((await see(await buy([[anywhere, 1], [inTema, 1]]))).branch.id).toBe(tema.id);
            const { order } = await world.buy(ama, other.biz, [[await world.product(other.biz), 1]]);
            expect((await db.businessOrder.findUnique({ where: { id: order.id } })).locationId).toBe(other.places[0].id);
        });

        test('omitting the outlet cannot reserve the last unit from two different branches', async () => {
            const first = await world.product(shop.biz, { locationId: osu.id, stockQty: 1 });
            const second = await world.product(shop.biz, { locationId: tema.id, stockQty: 1 });
            const result = await world.buy(ama, shop.biz, [[first, 1], [second, 1]]);
            expect(result).toMatchObject({ status: 409, code: 'NOT_AT_THIS_BRANCH' });
            expect([await world.stock(first), await world.stock(second)]).toEqual([1, 1]);
        });

        test('an order from an app that does not ask waits for the shop to say, and each branch sees its own list', async () => {
            const order = await buy([[await world.product(shop.biz), 1]]);
            expect(await see(order)).toMatchObject({ branch: null, branchNeeded: true });
            const list = async (branch) => (await world.call(packer, 'get', `/business-os/shop/orders?branchId=${branch.id}`)).body.orders.map((one) => one.id);
            expect(await list(osu)).toContain(order.id);
            expect(await list(tema)).toContain(order.id);
            expect((await post(order, '/branch', { locationId: other.places[0].id })).body.code).toBe('BRANCH_NOT_FOUND');
            const set = await post(order, '/branch', { locationId: tema.id });
            expect(set.body.order).toMatchObject({ branch: { id: tema.id }, branchNeeded: false });
            expect(await list(osu)).not.toContain(order.id);
            expect(await list(tema)).toContain(order.id);
            await world.until(() => toAma('Collect at Branch 2').length);
            expect((await post(order, '/branch', { locationId: tema.id })).status).toBe(200);
            await world.settle();
            expect(toAma('Collect at Branch 2')).toHaveLength(1);
            // The payment goes to the people of that branch.
            await world.accept(shop.owner, order);
            await world.pay(ama, shop.owner, order, '45.00');
            expect((await db.outsidePayment.findFirst({ where: { billId: order.id } })).outlet).toBe(tema.id);
        });
    });
});
