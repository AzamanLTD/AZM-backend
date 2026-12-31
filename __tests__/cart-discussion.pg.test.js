'use strict';

const { randomUUID } = require('node:crypto');
const { openShopApp, unique } = require('./helpers/shopApp');
jest.mock('uuid', () => ({ v4: () => require('crypto').randomUUID() }));

const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;
run('cart discussions in the customer support thread', () => {
    let w, buyer;
    beforeAll(async () => {
        w = await openShopApp(app => {
            app.use('/api/direct-messages', require('../routes/businessDirectMessageRoutes'));
            app.use('/api/storefront', require('../routes/storefrontCheckoutIntegrityRoutes'));
            app.use('/api/storefront', require('../routes/storefrontRoutes'));
            app.use('/api/business-os', require('../routes/businessOSRoutes'));
            app.use('/api/me', require('../routes/shopFulfilmentRoutes').customerRouter);
        });
        buyer = await w.user();
    }, 120000);
    afterAll(async () => {
        if (buyer) await w.db.cartOffer.deleteMany({ where: { customerId: buyer.id } });
        await w?.close();
    }, 120000);

    async function setup(category = 'RETAIL') {
        const { owner, biz } = await w.shop({ category, pay: category === 'RETAIL' });
        const product = await w.product(biz, { name: 'Box', price: '100.00', stockQty: 50 });
        const items = [{ productId: product.id, quantity: 5 }];
        const data = { businessId: biz.id, text: 'Can you do a better price?', localId: randomUUID(), expectedTotalGhs: '500.00', items };
        const ask = (patch = {}) => w.call(buyer, 'post', '/direct-messages/cart-question', { ...data, ...patch });
        const read = (as = owner, customer = buyer) => w.call(as, 'get', '/direct-messages/cart-questions?businessId=' + biz.id + '&userId=' + customer.id);
        const offer = (cartId, as = owner, offeredTotalGhs = '450.00') => w.call(as, 'post', '/direct-messages/cart-offer', {
            cartId, userId: buyer.id, businessId: biz.id, offeredTotalGhs,
        });
        const basket = (lines = items) => w.call(buyer, 'post', '/storefront/' + biz.id + '/basket', { items: lines });
        return { biz, owner, product, items, ask, read, offer, basket };
    }

    test('an exact cart goes from a question to a staff offer to one direct order', async () => {
        const { biz, items, ask, read, offer, basket } = await setup();
        expect((await ask({ expectedTotalGhs: '1.00' })).status).toBe(409);
        const question = await ask();
        expect(question.body).toMatchObject({ success: true, message: { senderType: 'user' } });
        expect((await ask()).body.message.id).toBe(question.body.message.id);
        const result = (await read()).body;
        expect(result).toMatchObject({ canOffer: true, completedPurchases: 0, carts: [{
            status: 'OPEN', totalGhs: '500.00', messageId: question.body.message.id,
            items: [{ name: 'Box', unitGhs: '100.00', quantity: 5 }],
        }] });
        const id = result.carts[0].id;
        const reader = await w.staff(biz, ['customers.messages']);
        expect((await read(reader)).body).toMatchObject({ canOffer: false, completedPurchases: null });
        expect((await offer(id, reader)).status).toBe(403);
        expect((await read(await w.user())).status).toBe(403);
        const manager = await w.staff(biz, ['customers.messages', 'marketing.promotions.manage']);
        for (const invalid of ['0.00', '500.00', '650.00', '4.001']) {
            expect((await offer(id, manager, invalid)).status).toBe(400);
        }
        const away = await w.staff(biz, ['customers.messages', 'marketing.promotions.manage']);
        await w.db.businessEmployee.updateMany({ where: { businessProfileId: biz.id, userId: away.id }, data: { status: 'ON_LEAVE' } });
        expect((await offer(id, away)).status).toBe(403);
        const race = await Promise.all([offer(id, manager), offer(id, manager)]);
        expect(race.map(r => r.status).sort()).toEqual([200, 409]);
        const conversation = async () => {
            const response = await w.call(buyer, 'get', '/direct-messages/my-thread?businessId=' + biz.id);
            expect(response.status).toBe(200);
            return response.body.messages.filter(m => m.cartOrder).map(m => ({ id: m.id, order: m.cartOrder }));
        };
        expect(await conversation()).toEqual([]);
        expect((await basket()).body.basket.cartOffer).toMatchObject({ id, offeredTotalGhs: '450.00' });
        const order = await w.buy(buyer, biz, [], { items, cartOfferId: id, expectedTotalGhs: '450.00', idempotencyKey: unique() });
        expect(order.status).toBe(201);
        const linked = [{ id: question.body.message.id, order: {
            businessProfileId: biz.id, orderId: order.order.id, orderRef: order.order.orderRef,
        } }];
        expect(await conversation()).toEqual(linked);
        expect((await read()).body).toMatchObject({ completedPurchases: 0, carts: [{ status: 'USED' }] });
        expect((await basket()).body.basket.cartOffer).toBeFalsy();

        const complete = async result => w.db.businessOrder.update({
            where: { id: result.order.id },
            data: { status: 'COMPLETED', completedAt: new Date(), shopStage: 'HANDED_OVER' },
        });
        const other = await setup();
        await complete(await w.buy(buyer, other.biz, [[other.product, 1]]));
        await complete(await w.buy(await w.user(), biz, [[(await w.product(biz, { price: '15.00', stockQty: 10 })), 1]]));
        expect((await read()).body.completedPurchases).toBe(0);
        await complete(order);
        expect(await conversation()).toEqual(linked);
        expect((await read()).body.completedPurchases).toBe(1);
        expect((await read(reader)).body.completedPurchases).toBeNull();
    });

    test('Eat can discuss items, while an expired question cannot become an offer', async () => {
        const { ask, read, offer } = await setup('FOOD_BEVERAGE');
        expect((await ask()).body).toMatchObject({ success: true });
        const { id } = (await read()).body.carts[0];
        await w.db.cartOffer.update({ where: { id }, data: { expiresAt: new Date(0) } });
        expect((await offer(id)).status).toBe(409);
    });

    test('quantity rules require actual units and cannot be mixed with a coupon', async () => {
        const { owner, basket, product, items } = await setup();
        const create = patch => w.call(owner, 'post', '/business-os/marketing/promotions', {
            name: 'Pack of three', discountType: 'PERCENT', discountValue: '10', scope: 'MIN_QUANTITY',
            buyQuantity: 3, startDate: new Date(Date.now() - 60000).toISOString(),
            endDate: new Date(Date.now() + 86400000).toISOString(), ...patch,
        });
        for (const invalid of [{ code: 'CODE' }, { buyQuantity: 1 }, { discountValue: '100' }, { applicableProductIds: [product.id] }]) {
            expect((await create(invalid)).status).toBe(400);
        }
        expect((await create({})).status).toBe(200);
        expect((await basket([{ ...items[0], quantity: 2 }])).body.basket).toMatchObject({
            totalGhs: '200.00', quantityDeal: { minQuantity: 3, percent: 10 },
        });
        expect((await basket()).body.basket).toMatchObject({ totalGhs: '450.00', discountGhs: '50.00' });
    });
});
