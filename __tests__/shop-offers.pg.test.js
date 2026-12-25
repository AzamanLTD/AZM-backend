'use strict';

/**
 * An offer the owner makes is seen on the product, costs what it says in the
 * basket, and is what the order comes to, on real PostgreSQL through the real
 * routes. All of it in cedis.
 */
let mockUuid = 0;
jest.mock('uuid', () => ({ v4: () => `offer-${Date.now()}-${(mockUuid += 1)}` }));

const { openShopApp, unique } = require('./helpers/shopApp');
const promotionService = require('../services/promotionService');

const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const DAY = 86400000;

run('offers (PostgreSQL)', () => {
    let world; let db; let ama;
    beforeAll(async () => {
        world = await openShopApp((app) => {
            app.use('/api/storefront', require('../routes/storefrontCheckoutIntegrityRoutes'));
            app.use('/api/storefront', require('../routes/storefrontRoutes'));
            app.use('/api/business-os', require('../routes/shopFulfilmentRoutes').staffRouter);
            app.use('/api/business-os', require('../routes/businessOSRoutes'));
            app.use('/api/business', require('../routes/businessRoutes'));
            app.use('/api/me', require('../routes/shopFulfilmentRoutes').customerRouter);
        });
        db = world.db;
        ama = await world.user({ displayName: 'Ama' });
    }, 120000);
    afterAll(() => world?.close(), 120000);

    const ends = () => new Date(Date.now() + 3 * DAY).toISOString();
    const offer = async (shop, body) => {
        const res = await world.call(shop.owner, 'post', '/business-os/marketing/promotions', {
            name: 'Christmas', discountType: 'PERCENT', scope: 'ORDER', startDate: new Date(Date.now() - DAY).toISOString(), endDate: ends(), ...body,
        });
        if (res.status !== 200) throw new Error(JSON.stringify(res.body));
        return res.body.data;
    };
    const onProducts = (shop, products, percent, more) => offer(shop, { discountValue: String(percent), scope: 'PRODUCT', applicableProductIds: products.map((p) => p.id), ...more });
    const line = ([product, quantity = 1, variants]) => ({ productId: product.id, quantity, ...(variants ? { variants } : {}) });
    const basket = async (shop, items, promotionCode, who = ama) =>
        (await world.call(who, 'post', `/storefront/${shop.biz.id}/basket`, { items: items.map(line), promotionCode })).body.basket;
    const buy = (shop, items, more, who = ama) => world.buy(who, shop.biz, items, more);
    const row = (order) => db.businessOrder.findUnique({ where: { id: order.id } });
    const end = (promotion) => db.businessPromotion.update({ where: { id: promotion.id }, data: { endDate: new Date(Date.now() - 1000) } });

    test('was, now and until when, on every public place that shows the product', async () => {
        const shop = await world.shop();
        const [bag, cap] = [await world.product(shop.biz, { name: 'Bag', price: '100.00' }), await world.product(shop.biz, { name: 'Cap', price: '40.00' })];
        const made = await onProducts(shop, [bag], 20);
        const says = { id: made.id, name: 'Christmas', kind: 'PERCENT', percentOff: '20', wasGhs: '100.00', nowGhs: '80.00', endsAt: made.endDate };

        const listed = (await world.call(ama, 'get', `/storefront/${shop.biz.id}/products`)).body.data.products;
        expect(listed.find((p) => p.id === bag.id).offer).toMatchObject(says);
        expect(listed.find((p) => p.id === cap.id).offer).toBeNull();
        const [shelf] = (await world.call(ama, 'get', `/storefront/${shop.biz.id}/shelves`)).body.data.shelves;
        expect(shelf.products.find((p) => p.id === bag.id)).toMatchObject({ priceGhs: '100.00', offer: says });
        expect((await world.call(ama, 'get', `/business/products/${bag.id}`)).body.product.offer).toMatchObject(says);
        const byShop = (await world.call(ama, 'get', `/business/${shop.biz.bizId}/products`)).body.products;
        expect(byShop.find((p) => p.id === bag.id).offer).toMatchObject(says);

        // The wall filters by what a thing costs now.
        const wall = (query) => world.call(ama, 'get', `/storefront/${shop.biz.id}/shelves/more?${query}`);
        expect((await wall('maxGhs=85')).body.data.products.map((p) => p.name).sort()).toEqual(['Bag', 'Cap']);

        await db.businessProfile.update({ where: { id: shop.biz.id }, data: { isPubliclyDiscoverable: true, isTesting: false } });
        const { searchDiscoveryItems, invalidateDiscoveryFeedCache } = require('../services/marketplace/discoveryService');
        await invalidateDiscoveryFeedCache?.();
        const feed = await searchDiscoveryItems(db, { q: 'Bag' });
        const card = feed.items.find((item) => item.id === bag.id);
        expect(card.pricing.amount).toBe('100.00');
        expect(card.offer).toMatchObject({ ...says, endsAt: expect.anything() });
    });

    test('a dish shows no price that a table bill would not charge', async () => {
        const eat = await world.shop({ category: 'FOOD_BEVERAGE' });
        const rice = await world.product(eat.biz, { name: 'Jollof', price: '50.00' });
        await onProducts(eat, [rice], 10);
        const [listed] = (await world.call(ama, 'get', `/storefront/${eat.biz.id}/products`)).body.data.products;
        expect(listed.offer).toBeNull();
    });

    test('each product keeps its own price in one basket, and the order comes to the same', async () => {
        const shop = await world.shop();
        const mug = await world.product(shop.biz, { name: 'Mug', price: '9.99' });
        const tee = await world.product(shop.biz, { name: 'Tee', price: '50.00', variants: [{ name: 'S' }, { name: 'L', priceDeltaGhs: '5.00' }] });
        const plain = await world.product(shop.biz, { name: 'Pen', price: '3.00' });
        const onMug = await onProducts(shop, [mug], 15, { name: 'Mugs' });
        const onTee = await onProducts(shop, [tee], 20, { name: 'Tees' });
        // A weaker one on the same product is not added to it.
        await onProducts(shop, [tee], 5, { name: 'Tees too' });

        const items = [[mug, 3], [tee, 2, { Size: 'L' }], [plain, 1]];
        const seen = await basket(shop, items);
        // One mug is 8.4915, so 8.49, and three are three times that.
        expect(seen.lines.map(({ unitGhs, nowGhs, lineGhs }) => [unitGhs, nowGhs, lineGhs])).toEqual([
            ['9.99', '8.49', '25.47'], ['55.00', '44.00', '88.00'], ['3.00', null, '3.00'],
        ]);
        expect(seen.lines[1].offer).toMatchObject({ id: onTee.id, name: 'Tees', endsAt: onTee.endDate });
        expect(seen).toMatchObject({ subtotalGhs: '142.97', discountGhs: '26.50', totalGhs: '116.47', code: null, canOrder: true });
        expect(seen.offers.map(({ name, discountGhs }) => [name, discountGhs])).toEqual([['Tees', '22.00'], ['Mugs', '4.50']]);

        const { status, order } = await buy(shop, items, { expectedTotalGhs: seen.totalGhs });
        expect(status).toBe(201);
        const kept = await row(order);
        expect(kept.amountGhs.toFixed(2)).toBe('116.47');
        expect(kept.discountAmount.toFixed(2)).toBe('26.50');
        expect(kept.promotionId).toBe(onTee.id);
        expect(kept.offersApplied).toEqual([
            { promotionId: onTee.id, name: 'Tees', discountGhs: '22.00' }, { promotionId: onMug.id, name: 'Mugs', discountGhs: '4.50' },
        ]);
        const used = await db.businessPromotion.findMany({ where: { id: { in: [onTee.id, onMug.id] } }, select: { usageCount: true } });
        expect(used.map((p) => p.usageCount)).toEqual([1, 1]);
        const mine = (await world.call(ama, 'get', `/me/shop-orders/${order.id}`)).body.order;
        expect(mine).toMatchObject({ amount: '116.47', discountGhs: '26.50' });
    });

    test('the one-product order costs what its page says', async () => {
        const shop = await world.shop();
        const bag = await world.product(shop.biz, { price: '100.00' });
        const made = await onProducts(shop, [bag], 25);
        const order = (more) => world.call(ama, 'post', `/storefront/${shop.biz.id}/order`, { productId: bag.id, quantity: 2, currency: 'GHS', idempotencyKey: unique(), ...more });
        const res = await order({ expectedTotalGhs: '150.00' });
        expect(res.status).toBe(201);
        expect((await row(res.body.data.order))).toMatchObject({ promotionId: made.id });
        expect((await row(res.body.data.order)).amountGhs.toFixed(2)).toBe('150.00');

        await end(made);
        const changed = await order({ expectedTotalGhs: '150.00' });
        expect(changed.status).toBe(409);
        expect(changed.body).toMatchObject({ code: 'TOTAL_CHANGED', totalGhs: '200.00' });
        expect(await db.businessOrder.count({ where: { businessProfileId: shop.biz.id } })).toBe(1);
        expect((await db.businessPromotion.findUnique({ where: { id: made.id } })).usageCount).toBe(1);
    });

    test('a code in the basket: used, or a plain reason, never in place of a better offer', async () => {
        const shop = await world.shop();
        const bag = await world.product(shop.biz, { price: '100.00' });
        await onProducts(shop, [bag], 10);
        const half = await offer(shop, { code: 'half', discountValue: '50', perCustomerLimit: 1 });
        await offer(shop, { code: 'FIVE', discountValue: '5' });

        const items = [[bag, 1]];
        const seen = await basket(shop, items, ' half ');
        expect(seen).toMatchObject({ discountGhs: '50.00', totalGhs: '50.00', code: { code: 'HALF', applied: true, refusal: null } });
        expect(seen.lines[0].nowGhs).toBeNull();
        const bought = await buy(shop, items, { promotionCode: 'half', expectedTotalGhs: '50.00' });
        expect(bought.status).toBe(201);
        expect(await row(bought.order)).toMatchObject({ promotionId: half.id, promotionCode: 'HALF', offersApplied: null });

        for (const [code, refusal] of [['half', 'PROMOTION_CUSTOMER_LIMIT_REACHED'], ['FIVE', 'PROMOTION_BETTER_ALREADY'], ['nope', 'PROMOTION_NOT_FOUND']]) {
            const now = await basket(shop, items, code);
            expect(now).toMatchObject({ totalGhs: '90.00', canOrder: true, code: { applied: false, refusal } });
            expect(now.code.message).toMatch(/\.$/);
            expect((await buy(shop, items, { promotionCode: code })).code).toBe(refusal);
        }
    });

    test('an amount off and a lowest order, in cedis', async () => {
        const shop = await world.shop();
        const bag = await world.product(shop.biz, { price: '60.00' });
        const made = await offer(shop, { discountType: 'FLAT', amountOffGhs: '15', minSpendGhs: '100', name: '15 off' });
        // The stand-in the older column keeps is not said to anybody.
        expect(made).toMatchObject({ discountValue: null, amountOffGhs: '15.00', minSpendGhs: '100.00' });
        const [open] = (await world.call(ama, 'get', `/business/${shop.biz.bizId}/promotions`)).body.promotions;
        expect(open).toMatchObject({ discountValue: null, amountOffGhs: '15.00', minSpendGhs: '100.00' });
        // It depends on the rest of the basket, so it is said without a price.
        const [listed] = (await world.call(ama, 'get', `/storefront/${shop.biz.id}/products`)).body.data.products;
        expect(listed.offer).toMatchObject({ kind: 'AMOUNT', amountOffGhs: '15.00', minSpendGhs: '100.00', wasGhs: null, nowGhs: null });

        expect(await basket(shop, [[bag, 1]])).toMatchObject({ discountGhs: '0.00', totalGhs: '60.00' });
        const two = await basket(shop, [[bag, 2]]);
        expect(two).toMatchObject({ discountGhs: '15.00', totalGhs: '105.00', offers: [{ name: '15 off', discountGhs: '15.00' }] });
        const { order } = await buy(shop, [[bag, 2]], { expectedTotalGhs: two.totalGhs });
        expect((await row(order)).amountGhs.toFixed(2)).toBe('105.00');

        const coded = await offer(shop, { code: 'BIG', discountType: 'FLAT', amountOffGhs: '40', minSpendGhs: '200' });
        expect((await basket(shop, [[bag, 2]], 'BIG')).code).toMatchObject({ applied: false, refusal: 'PROMOTION_MIN_SPEND_NOT_MET', message: 'This offer needs an order of at least GHS 200.00.' });
        // To a percent: the amount in cedis goes with the old kind.
        const change = (body) => world.call(shop.owner, 'patch', `/business-os/marketing/promotions/${coded.id}`, body);
        expect((await change({ discountType: 'PERCENT' })).status).toBe(400);
        expect((await change({ discountType: 'PERCENT', discountValue: '30' })).body.data).toMatchObject({ discountValue: '30', amountOffGhs: null });
        for (const bad of ['0', '-5', '1.234', 'abc']) expect((await change({ discountType: 'FLAT', amountOffGhs: bad })).status).toBe(400);
    });

    test('an offer that ends while the basket is open is said, not charged', async () => {
        const shop = await world.shop();
        const bag = await world.product(shop.biz, { price: '100.00', stockQty: 5 });
        const made = await onProducts(shop, [bag], 20);
        const items = [[bag, 1]];
        const { totalGhs } = await basket(shop, items);
        expect(totalGhs).toBe('80.00');
        const tries = { expectedTotalGhs: totalGhs, idempotencyKey: unique() };

        // Between the check and the discount: the order is withdrawn.
        const apply = promotionService.applyCheckoutPromotion;
        const spy = jest.spyOn(promotionService, 'applyCheckoutPromotion').mockImplementationOnce(async (...args) => { await end(made); return apply(...args); });
        const late = await buy(shop, items, tries);
        spy.mockRestore();
        expect(late.status).toBe(409);
        expect(late.body).toMatchObject({ code: 'TOTAL_CHANGED', totalGhs: '100.00' });
        expect(await db.businessOrder.findMany({ where: { businessProfileId: shop.biz.id }, select: { status: true } })).toEqual([{ status: 'CANCELLED' }]);
        expect(await world.stock(bag)).toBe(5);
        expect(world.notices.filter((n) => n.title.startsWith('New order') && n.userId === shop.owner.id)).toHaveLength(0);

        // Before it: nothing is written. The same key works once the total is agreed.
        expect((await buy(shop, items, tries)).code).toBe('TOTAL_CHANGED');
        expect(await db.businessOrder.count({ where: { businessProfileId: shop.biz.id } })).toBe(1);
        const agreed = await buy(shop, items, { ...tries, expectedTotalGhs: '100.00' });
        expect(agreed.status).toBe(201);
        expect((await buy(shop, items, { expectedTotalGhs: '1,00' })).code).toBe('INVALID_TOTAL');
        // An app that does not send the total still sells.
        expect((await buy(shop, items)).status).toBe(201);
    });

    test('a line that cannot be ordered is named, and the basket then has no total', async () => {
        const shop = await world.shop();
        const other = await world.shop();
        const sizes = { variants: [{ name: 'S' }, { name: 'M' }] };
        const tee = await world.product(shop.biz, { name: 'Tee', price: '50.00', ...sizes, stockQty: 3, sizeStock: { group: 'Size', left: { S: 1, M: 2 } } });
        const last = await world.product(shop.biz, { name: 'Lamp', stockQty: 1 });
        const hidden = await world.product(shop.biz, { name: 'Old', isActive: false });
        const out = await world.product(shop.biz, { name: 'Out', isAvailable: false });
        const unpriced = await world.product(shop.biz, { name: 'New', price: null });
        const theirs = await world.product(other.biz, { name: 'Theirs' });
        const seen = await basket(shop, [
            [tee, 2, { Size: 'S' }], [tee, 2, { Size: 'M' }], [tee, 1], [last, 2], [hidden, 1], [out, 1], [unpriced, 1], [theirs, 1], [last, 0],
        ]);
        expect(seen.lines.map((l) => l.problem?.code ?? null)).toEqual([
            'INSUFFICIENT_STOCK', null, 'INVALID_PRODUCT_OPTIONS', 'INSUFFICIENT_STOCK', 'NOT_AVAILABLE', 'SOLD_OUT', 'GHS_PRICE_UNAVAILABLE', 'NOT_AVAILABLE', 'QUANTITY_INVALID',
        ]);
        expect(seen.lines[0].problem).toMatchObject({ available: 1, message: 'Only 1 left of Tee (S).' });
        // Another shop's product answers as one that does not exist.
        expect(seen.lines[7].name).toBeNull();
        expect(seen).toMatchObject({ subtotalGhs: null, discountGhs: null, totalGhs: null, offers: [], canOrder: false });

        const post = (biz, body) => world.call(ama, 'post', `/storefront/${biz}/basket`, body);
        expect((await post(shop.biz.id, { items: [] })).body.code).toBe('BASKET_EMPTY');
        expect((await post('nobody', { items: [line([tee, 1])] })).body.code).toBe('BUSINESS_NOT_FOUND');
    });
});
