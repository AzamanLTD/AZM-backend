'use strict';

/**
 * Who hears about an online order, on real PostgreSQL through the real routes:
 * the owner and staff who work on orders about a new one, the customer about each
 * step they wait for. Once, also when a request is repeated.
 */
let mockUuid = 0;
jest.mock('uuid', () => ({ v4: () => `heard-${Date.now()}-${(mockUuid += 1)}` }));

const { openShopApp, unique } = require('./helpers/shopApp');

const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;

run('people hear about an order (PostgreSQL)', () => {
    let world; let shop; let ama; let bag; let packer; let clerk;
    beforeAll(async () => {
        world = await openShopApp((app) => {
            app.use('/api/storefront', require('../routes/storefrontCheckoutIntegrityRoutes'));
            app.use('/api/storefront', require('../routes/storefrontRoutes'));
            app.use('/api/business-os', require('../routes/shopFulfilmentRoutes').staffRouter);
        });
        shop = await world.shop();
        ama = await world.user({ displayName: 'Ama' });
        packer = await world.staff(shop.biz, ['orders.manage']);
        clerk = await world.staff(shop.biz, ['orders.view']);
        bag = await world.product(shop.biz, { stockQty: 20 });
    }, 120000);
    afterAll(() => world?.close(), 120000);
    beforeEach(() => world.forget());

    const toShop = () => world.notices.filter((n) => n.userId !== ama.id);
    const toAma = () => world.notices.filter((n) => n.userId === ama.id);

    test.each(['checkout', 'order'])('a new order (%s) reaches the owner and staff who work on orders, once', async (route) => {
        const body = {
            currency: 'GHS', idempotencyKey: unique(),
            ...(route === 'order' ? { productId: bag.id, quantity: 2 } : { paymentMode: 'DIRECT', items: [{ productId: bag.id, quantity: 2 }] }),
        };
        const send = () => world.call(ama, 'post', `/storefront/${shop.biz.id}/${route}`, body);
        // Together, then once more: one order, one notice each.
        const answers = [...await Promise.all([send(), send(), send()]), await send()];
        const ids = new Set(answers.map((a) => a.body.data?.order?.id).filter(Boolean));
        expect(ids.size).toBe(1);
        await world.until(() => toShop().length >= 2);
        await world.settle();
        expect(toShop().map((n) => n.userId).sort()).toEqual([shop.owner.id, packer.id].sort());
        expect(toShop().some((n) => n.userId === clerk.id)).toBe(false);
        const [orderId] = ids;
        for (const notice of toShop()) {
            expect(notice.actionPayload).toMatchObject({ opens: 'ORDER', orderId, businessId: shop.biz.id });
            expect(notice.body).toBe('Ama ordered Bag x2 for GH₵ 90.00. To be collected. Not paid yet.');
        }
        const rows = await world.db.businessNotification.findMany({ where: { businessProfileId: shop.biz.id, type: 'NEW_ORDER' } });
        expect(rows.filter((row) => row.metadata.orderId === orderId)).toHaveLength(1);
        expect(rows.every((row) => row.metadata.opens === 'ORDER')).toBe(true);
    });

    test('the customer hears accepted and ready, not packed, and a repeated step says nothing new', async () => {
        const { order } = await world.buy(ama, shop.biz, [[bag, 1]]);
        const step = (stage) => world.call(packer, 'post', `/business-os/shop/orders/${order.id}/stage`, { stage });
        const both = await Promise.all([step('ACCEPTED'), step('ACCEPTED')]);
        expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
        expect((await step('ACCEPTED')).status).toBe(409);
        expect((await step('PACKED')).status).toBe(200);
        expect((await step('READY')).status).toBe(200);
        await world.until(() => toAma().length >= 2);
        await world.settle();
        expect(toAma().map((n) => n.title)).toEqual(['Order accepted', 'Ready to collect']);
        expect(toAma()[1].actionPayload).toMatchObject({ action: 'OPEN_ORDER', orderId: order.id, status: 'READY' });
        // Somebody waits for it, so it may ring at night too.
        const { kindOf } = require('../services/notificationChoices');
        expect(kindOf(toAma()[1].category, toAma()[1].actionPayload)).toBe('orders');
    });

    test('a delivery is on its way', async () => {
        const address = await world.db.customerAddress.create({ data: { userId: ama.id, line1: '1 Oxford St', isDefault: true } });
        const { order } = await world.buy(ama, shop.biz, [[bag, 1]], { fulfilment: 'DELIVERY', addressId: address.id });
        await world.until(() => toShop().length >= 2);
        expect(toShop()[0].body).toContain('For delivery');
        await world.accept(shop.owner, order);
        await world.until(() => toAma().length >= 1);
        expect(toAma()[0].title).toBe('Order accepted');
        world.forget();
        await world.call(shop.owner, 'post', `/business-os/shop/orders/${order.id}/stage`, { stage: 'OUT_FOR_DELIVERY' });
        await world.until(() => toAma().length >= 1);
        expect(toAma()[0]).toMatchObject({ title: 'On its way', actionPayload: { orderId: order.id, status: 'OUT_FOR_DELIVERY' } });
    });

    test('a restaurant order is heard the same way', async () => {
        const kitchen = await world.shop({ category: 'FOOD_BEVERAGE' });
        const rice = await world.product(kitchen.biz, { name: 'Jollof', price: '30.00' });
        const { order } = await world.buy(ama, kitchen.biz, [[rice, 1]]);
        await world.until(() => world.notices.some((n) => n.userId === kitchen.owner.id));
        expect(world.notices.find((n) => n.userId === kitchen.owner.id).actionPayload).toMatchObject({ opens: 'ORDER', orderId: order.id });
    });
});
