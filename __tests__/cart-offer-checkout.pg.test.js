'use strict';

// Exercise the same two routers used by a phone. The negotiation side has
// already authorized one private price. A purchase must consume it once.
const { randomUUID } = require('crypto');
const { openShopApp, unique } = require('./helpers/shopApp');
const { signature } = require('../services/cartOffers');

jest.mock('uuid', () => ({ v4: () => require('crypto').randomUUID() }));

const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;
run('reviewed cart prices at checkout (PostgreSQL)', () => {
    let world, db, buyer;
    const ids = [];

    beforeAll(async () => {
        world = await openShopApp(app => {
            app.use('/api/storefront', require('../routes/storefrontCheckoutIntegrityRoutes'));
            app.use('/api/storefront', require('../routes/storefrontRoutes'));
            app.use('/api/business-os', require('../routes/businessOSRoutes'));
            app.use('/api/me', require('../routes/shopFulfilmentRoutes').customerRouter);
        });
        db = world.db;
        buyer = await world.user();
    }, 120000);

    afterAll(async () => {
        if (ids.length) await db.cartOffer.deleteMany({ where: { id: { in: ids } } });
        await world?.close();
    }, 120000);

    async function cart() {
        const { owner, biz } = await world.shop();
        const tee = await world.product(biz, {
            name: 'Tee', price: '100.00', stockQty: 10,
            variants: [{ name: 'S' }, { name: 'M' }],
        });
        const bag = await world.product(biz, { name: 'Bag', price: '300.00', stockQty: 10 });
        const items = [
            { productId: tee.id, variants: { Size: 'M' }, quantity: 2 },
            { productId: bag.id, quantity: 1 },
        ];
        const read = (more = {}, who = buyer) => world.call(who, 'post', '/storefront/' + biz.id + '/basket', { items, ...more });
        const basket = (await read()).body.basket;
        expect(basket.totalGhs).toBe('500.00');
        const lines = basket.lines.map(({ productId, quantity, variants, unitGhs, name }) => ({ productId, quantity, variants, unitGhs, name }));
        const offer = await db.cartOffer.create({ data: {
            businessProfileId: biz.id, customerId: buyer.id, conversationId: randomUUID(), messageId: randomUUID(),
            items: lines, signature: signature(lines), subtotalGhs: '500.00', totalGhs: '500.00', offeredTotalGhs: '450.00',
            offeredById: owner.id, expiresAt: new Date(Date.now() + 3600000), offeredAt: new Date(),
        } });
        ids.push(offer.id);
        const request = { cartOfferId: offer.id, expectedTotalGhs: '450.00', idempotencyKey: unique() };
        const buy = (more = {}, who = buyer) => world.buy(who, biz, [], { items, ...request, ...more });
        const promotion = async percent => {
            const r = await world.call(owner, 'post', '/business-os/marketing/promotions', {
                name: 'Tee price', discountType: 'PERCENT', discountValue: String(percent),
                scope: 'PRODUCT', applicableProductIds: [tee.id], startDate: new Date(Date.now() - 60000).toISOString(),
                endDate: new Date(Date.now() + 86400000).toISOString(),
            });
            expect(r.status).toBe(200);
        };
        return { owner, biz, tee, bag, read, buy, request, items, offer, promotion };
    }

    test('an older checkout gets its quantity deal and leaves the private price unused', async () => {
        const { owner, biz, read, buy, items, offer } = await cart();
        const created = await world.call(owner, 'post', '/business-os/marketing/promotions', {
            name: 'Three for less', scope: 'MIN_QUANTITY', discountType: 'PERCENT', discountValue: '5',
            buyQuantity: 3, startDate: new Date(Date.now() - 60000).toISOString(), endDate: new Date(Date.now() + 86400000).toISOString(),
        });
        expect(created.status).toBe(200);
        expect((await read({ items: [items[0]] })).body.basket).toMatchObject({
            totalGhs: '200.00', quantityDeal: { minQuantity: 3, percent: 5 },
        });
        expect((await read()).body.basket).toMatchObject({
            totalGhs: '475.00', discountGhs: '25.00', cartOffer: { offeredTotalGhs: '450.00', accepted: false },
        });
        const result = await buy({ cartOfferId: undefined, expectedTotalGhs: '475.00' });
        expect(result.status).toBe(201);
        expect(Number(result.order.amountGhs)).toBe(475);
        expect(result.order.promotionId).toBe(created.body.data.id);
        expect((await db.cartOffer.findUnique({ where: { id: offer.id } })).consumedAt).toBeNull();
    });

    test('a private cart price survives courier reassignment and separate fee reapproval', async () => {
        const service = require('../services/shopFulfilmentService');
        const { owner, biz, buy } = await cart();
        const house = { kind: 'IN_HOUSE' };
        const rider = { kind: 'COURIER', name: 'Local courier' };
        await service.writeStoreOptions(db, biz.id, { delivery: true, deliveryPlan: { inHouse: true, couriers: [rider.name] } });
        const address = await service.createAddress(db, buyer.id, { line1: 'Market Road' });
        const delivery = { fulfilment: 'DELIVERY', addressId: address.id };
        const { status, order } = await buy(delivery);
        expect(status).toBe(201);
        expect(order).not.toHaveProperty('shopCourier');
        const scope = { orderId: order.id, businessProfileId: biz.id, actorId: owner.id };
        await service.moveStage(db, { ...scope, stage: 'ACCEPTED' });
        expect(await service.staffOrder(db, scope)).toMatchObject({
            courier: null, dispatchRequired: true, canHandOver: true, canOfferDeliveryFee: false,
        });
        const deliver = () => service.handOver(db, { ...scope, code: service.pickupCodeFor(order.id), collected: true });
        await expect(deliver()).rejects.toMatchObject({ code: 'DISPATCH_REQUIRED' });
        const approve = async (courier, version, amountGhs) => {
            await service.deliveryFee(db, { ...scope, userId: owner.id, input: { courier, amountGhs, version } });
            await service.deliveryFee(db, { orderId: order.id, userId: buyer.id, deciding: true,
                input: { courier, amountGhs, version: version + 1, decision: 'ACCEPTED' } });
        };
        await service.chooseCourier(db, { ...scope, courier: house, previous: null });
        await approve(house, 0, '6.00');
        await service.chooseCourier(db, { ...scope, courier: rider, previous: house, expectedDeliveryFeeVersion: 1 });
        const dispatch = expectedDeliveryFeeVersion => service.moveStage(db, {
            ...scope, stage: 'OUT_FOR_DELIVERY', expectedCourier: rider, expectedDeliveryFeeVersion,
        });
        await expect(dispatch(1)).rejects.toMatchObject({ code: 'DELIVERY_REVIEW' });
        await approve(rider, 1, '8.50');
        await dispatch(2);
        const replay = await buy(delivery);
        expect(replay.status).toBe(200);
        expect(replay.order).not.toHaveProperty('shopCourier');
        expect(Number(replay.order.amountGhs)).toBe(450);
        const mine = await service.customerOrder(db, { userId: buyer.id, orderId: order.id });
        expect(mine).not.toHaveProperty('dispatchRequired');
        expect(mine.deliveryFee).toMatchObject({ amountGhs: '8.50', status: 'ACCEPTED' });
        expect((await deliver()).stage).toBe('HANDED_OVER');
    });

    test('an accepted price replaces other offers and retries never change it', async () => {
        const { read, buy, request, tee, bag, promotion } = await cart();
        await promotion(10);
        const before = (await read()).body.basket;
        expect(before).toMatchObject({ totalGhs: '480.00', cartOffer: { id: request.cartOfferId, offeredTotalGhs: '450.00', accepted: false } });
        expect(before.lines[0].nowGhs).toBe('90.00');
        const accepted = (await read({ cartOfferId: request.cartOfferId })).body.basket;
        expect(accepted).toMatchObject({
            subtotalGhs: '500.00', totalGhs: '450.00', discountGhs: '50.00', offers: [], cartOffer: { accepted: true },
        });
        expect(accepted.lines[0]).toMatchObject({ lineGhs: '200.00', nowGhs: null, offer: null });

        const first = await buy();
        expect(first.status).toBe(201);
        const order = await db.businessOrder.findUnique({ where: { id: first.order.id } });
        expect(order.amountGhs.toFixed(2)).toBe('450.00');
        expect(order.discountAmount.toFixed(2)).toBe('50.00');
        expect(order.promotionId).toBeNull();
        const receipt = await world.call(buyer, 'get', '/me/shop-orders/' + order.id);
        expect(receipt.body.order).toMatchObject({ amount: '450.00', discountGhs: '50.00' });
        const consumed = await db.cartOffer.findUnique({ where: { id: request.cartOfferId } });
        expect(consumed).toMatchObject({ orderId: order.id, consumedAt: expect.any(Date) });
        expect((await read()).body.basket.cartOffer).toBeFalsy();

        await promotion(40);
        const retry = await buy();
        expect(retry.status).toBe(200);
        expect(retry.order.id).toBe(order.id);
        expect(Number(retry.order.amountGhs)).toBe(450);
        expect((await buy({ cartOfferId: randomUUID() })).status).toBe(409);
        expect((await buy({ expectedTotalGhs: '449.00' })).status).toBe(409);
        expect((await buy({ cartOfferId: undefined })).status).toBe(409);
        expect(await world.stock(tee)).toBe(8);
        expect(await world.stock(bag)).toBe(9);
    });

    test('the price is private and changing size at the same price rolls back both order and stock', async () => {
        const { read, request, buy, items, tee, biz, offer } = await cart();
        const stranger = await world.user();
        const changed = [{ ...items[0], variants: { Size: 'S' } }, items[1]];
        expect((await read({}, stranger)).body.basket.cartOffer).toBeFalsy();
        expect((await read({ items: changed, cartOfferId: request.cartOfferId })).status).toBe(409);
        expect((await buy({}, stranger)).status).toBe(409);
        expect((await buy({ items: changed })).status).toBe(409);
        expect((await buy({ expectedTotalGhs: '440.00' })).status).toBe(409);
        for (const more of [{ expectedTotalGhs: null }, { paymentMode: 'ESCROW' }, { promotionCode: 'EXTRA' }, { idempotencyKey: '' }]) {
            expect((await buy(more)).status).toBe(400);
        }
        expect(await db.businessOrder.count({ where: { businessProfileId: biz.id } })).toBe(0);
        expect(await world.stock(tee)).toBe(10);
        expect((await db.cartOffer.findUnique({ where: { id: offer.id } })).consumedAt).toBeNull();
        expect((await buy()).status).toBe(201);
    });

    test('a newly better automatic promotion or an expired quote requires a new review', async () => {
        const { read, request, buy, promotion, offer } = await cart();
        await db.cartOffer.update({ where: { id: offer.id }, data: { expiresAt: new Date(Date.now() - 60000) } });
        expect((await buy()).status).toBe(409);
        await db.cartOffer.update({ where: { id: offer.id }, data: { expiresAt: new Date(Date.now() + 60000) } });
        await promotion(40);
        expect((await read()).body.basket.totalGhs).toBe('420.00');
        expect((await read({ cartOfferId: request.cartOfferId })).status).toBe(409);
        expect((await buy()).status).toBe(409);
    });

    test('simultaneous retries with the same key both carry the discounted receipt', async () => {
        const { buy, biz, bag } = await cart();
        const attempts = await Promise.all([buy(), buy()]);
        expect(attempts.map(a => a.status).sort()).toEqual([200, 201]);
        for (const result of attempts) {
            expect(result.order.id).toBe(attempts[0].order.id);
            expect(Number(result.order.amountGhs)).toBe(450);
            expect(result.order.items).toHaveLength(2);
        }
        expect(await db.businessOrder.count({ where: { businessProfileId: biz.id } })).toBe(1);
        expect(await world.stock(bag)).toBe(9);
    });

    test('two different checkout keys cannot spend the same private price twice', async () => {
        const { buy, biz, bag } = await cart();
        const attempts = await Promise.all([buy(), buy({ idempotencyKey: unique() })]);
        expect(attempts.map(a => a.status).sort()).toEqual([201, 409]);
        expect(await db.businessOrder.count({ where: { businessProfileId: biz.id } })).toBe(1);
        expect(await world.stock(bag)).toBe(9);
    });
});
