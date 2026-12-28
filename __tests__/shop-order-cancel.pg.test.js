'use strict';

/**
 * Cancelling orders on real PostgreSQL through the real routes: stock back once,
 * money the shop had confirmed owed back, the customer told with the reason, and
 * what the customer may cancel alone.
 */
let mockUuid = 0;
jest.mock('uuid', () => ({ v4: () => `cancel-${Date.now()}-${(mockUuid += 1)}` }));

const { openShopApp } = require('./helpers/shopApp');

const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;

run('cancelling an order (PostgreSQL)', () => {
    let world; let shop; let ama; let bag; let packer; let other;
    beforeAll(async () => {
        world = await openShopApp((app) => {
            app.use('/api/external-payments', require('../routes/externalPaymentRoutes'));
            app.use('/api/storefront', require('../routes/storefrontCheckoutIntegrityRoutes'));
            app.use('/api/storefront', require('../routes/storefrontRoutes'));
            app.use('/api/business-os', require('../routes/shopFulfilmentRoutes').staffRouter);
            app.use('/api/business-os', require('../routes/businessOSRoutes'));
            app.use('/api/me', require('../routes/shopFulfilmentRoutes').customerRouter);
        });
        shop = await world.shop();
        other = await world.shop();
        ama = await world.user();
        packer = await world.staff(shop.biz, ['orders.manage']);
    }, 120000);
    afterAll(() => world?.close(), 120000);
    beforeEach(async () => { world.forget(); bag = await world.product(shop.biz, { stockQty: 10 }); });

    const row = (order) => world.db.businessOrder.findUnique({ where: { id: order.id } });
    const cancel = (order, reason = 'We ran out', who = packer) => world.call(who, 'post', `/business-os/shop/orders/${order.id}/cancel`, { reason });
    const owedOf = (order) => world.db.outsidePayment.findUnique({ where: { kind_billId: { kind: 'ORDER', billId: order.id } } });

    test('the shop cancels with a reason: stock back once, the customer told once, and it is remembered', async () => {
        const { order } = await world.buy(ama, shop.biz, [[bag, 3]]);
        expect(await world.stock(bag)).toBe(7);
        expect((await cancel(order, '  ')).body.code).toBe('REASON_REQUIRED');
        await world.settle();
        world.forget();
        const both = await Promise.all([cancel(order), cancel(order)]);
        expect(both.map((r) => r.status)).toEqual([200, 200]);
        expect(both.map((r) => r.body.already).sort()).toEqual([false, true]);
        expect(both[0].body).toMatchObject({ success: true, moneyOwedGhs: null, paymentToCheck: false, order: { id: order.id, status: 'CANCELLED' } });
        expect(await world.stock(bag)).toBe(10);
        expect(await row(order)).toMatchObject({ status: 'CANCELLED', cancelReason: 'BY_SHOP', cancelNote: 'We ran out', cancelledById: packer.id });
        await world.until(() => world.notices.length);
        await world.settle();
        expect(world.notices).toHaveLength(1);
        expect(world.notices[0]).toMatchObject({ userId: ama.id, title: 'Order cancelled', actionPayload: { action: 'OPEN_ORDER', orderId: order.id } });
        expect(world.notices[0].body).toContain('Reason: We ran out');
        expect(await world.db.auditLog.count({ where: { action: 'SHOP_ORDER_CANCELLED', targetId: order.id } })).toBe(1);
        // The older proof of payment page says it was cancelled, not that it ran out of time.
        expect((await world.payment(ama, order)).closed).toMatchObject({ reason: 'CANCELLED' });
    });

    test('money the shop had confirmed is owed back, and its income line stays until it is sent', async () => {
        const { order } = await world.buy(ama, shop.biz, [[bag, 2]]);
        await world.accept(shop.owner, order);
        await world.pay(ama, shop.owner, order, '90.00');
        await world.settle();
        world.forget();
        const res = await cancel(order);
        expect(res.status).toBe(200);
        expect(res.body.moneyOwedGhs).toBe('90.00');
        expect(await owedOf(order)).toMatchObject({ status: 'CONFIRMED', refundState: 'OWED' });
        expect(String((await owedOf(order)).refundAmount)).toBe('90');
        expect(await world.stock(bag)).toBe(10);
        await world.until(() => world.notices.filter((n) => n.userId === ama.id).length >= 2);
        expect(world.notices.filter((n) => n.userId === ama.id).map((n) => n.title).sort()).toEqual(['Order cancelled', 'Your payment']);
        // The other request finds it done, and nothing is owed twice.
        expect((await cancel(order)).body).toMatchObject({ already: true, moneyOwedGhs: null });
        expect(String((await owedOf(order)).refundAmount)).toBe('90');
        expect(await world.payment(ama, order)).toMatchObject({ state: 'REFUND' });
    });

    test('a proof nobody answered yet still waits, and can go back afterwards', async () => {
        const { order } = await world.buy(ama, shop.biz, [[bag, 1]]);
        await world.accept(shop.owner, order);
        const now = await world.payment(ama, order);
        await world.call(ama, 'post', `/external-payments/bills/ORDER/${order.id}/proof/details`, {
            version: now.version, revision: now.details.revision, amount: '45.00', transactionId: '40019876543', readBy: 'TYPED',
        });
        expect((await cancel(order)).body).toMatchObject({ success: true, moneyOwedGhs: null, paymentToCheck: true });
        const seen = await world.payment(shop.owner, order);
        const back = await world.call(shop.owner, 'post', `/external-payments/bills/ORDER/${order.id}/review`, {
            version: seen.version, type: 'CONFIRM', received: '45.00', checkedExternally: true, then: 'REFUND',
        });
        expect(back.status).toBe(200);
        expect(await owedOf(order)).toMatchObject({ status: 'REFUND', refundState: 'OWED' });
    });

    test('many at once: each on its own, and another shop’s order is as good as none', async () => {
        const [a, b] = [await world.buy(ama, shop.biz, [[bag, 1]]), await world.buy(ama, shop.biz, [[bag, 1]])];
        await world.accept(shop.owner, b.order);
        await world.pay(ama, shop.owner, b.order, '45.00');
        const foreign = await world.buy(ama, other.biz, [[await world.product(other.biz, { stockQty: 5 }), 1]]);
        await world.db.businessOrder.update({ where: { id: b.order.id }, data: { shopStage: 'HANDED_OVER', status: 'COMPLETED' } });
        const res = await world.call(packer, 'post', '/business-os/shop/orders/cancel', { orderIds: [a.order.id, b.order.id, foreign.order.id, 'nothing'], reason: 'Closed today' });
        expect(res.body.results).toEqual([
            expect.objectContaining({ orderId: a.order.id, cancelled: true }),
            expect.objectContaining({ orderId: b.order.id, cancelled: false, code: 'ORDER_CLOSED' }),
            { orderId: foreign.order.id, cancelled: false, code: 'ORDER_NOT_FOUND', message: 'Order not found.' },
            { orderId: 'nothing', cancelled: false, code: 'ORDER_NOT_FOUND', message: 'Order not found.' },
        ]);
        expect((await row(foreign.order)).status).toBe('AWAITING_PAYMENT');
        expect((await world.call(ama, 'post', '/business-os/shop/orders/cancel', { orderIds: [a.order.id], reason: 'x' })).status).toBe(403);
    });

    test('the older bulk route owes the money back too', async () => {
        const { order } = await world.buy(ama, shop.biz, [[bag, 1]]);
        await world.accept(shop.owner, order);
        await world.pay(ama, shop.owner, order, '45.00');
        const res = await world.call(packer, 'post', '/business-os/orders/bulk-status', { orderIds: [order.id], status: 'CANCELLED' });
        expect(res.body).toMatchObject({ success: true, updated: 1, skipped: 0 });
        expect(await owedOf(order)).toMatchObject({ refundState: 'OWED' });
        expect(await world.stock(bag)).toBe(10);
        // Again: done already, and nothing moves.
        expect((await world.call(packer, 'post', '/business-os/orders/bulk-status', { orderIds: [order.id], status: 'CANCELLED' })).body).toMatchObject({ success: true, updated: 0 });
        expect(await world.stock(bag)).toBe(10);
    });

    describe('the customer', () => {
        const drop = (order, who = ama) => world.call(who, 'post', `/me/shop-orders/${order.id}/cancel`, { reason: 'Changed my mind' });

        test('cancels while nobody accepted it and nothing was paid; the shop is told', async () => {
            const { order } = await world.buy(ama, shop.biz, [[bag, 4]]);
            await world.settle();
            world.forget();
            const kofi = await world.user();
            expect((await drop(order, kofi)).status).toBe(404);
            const both = await Promise.all([drop(order), drop(order)]);
            expect(both.map((r) => r.body.already).sort()).toEqual([false, true]);
            expect(await world.stock(bag)).toBe(10);
            expect(await row(order)).toMatchObject({ status: 'CANCELLED', cancelReason: 'BY_CUSTOMER', cancelNote: 'Changed my mind' });
            await world.until(() => world.notices.length >= 2);
            await world.settle();
            expect(world.notices.map((n) => n.userId).sort()).toEqual([shop.owner.id, packer.id].sort());
            expect(world.notices[0].actionPayload).toMatchObject({ opens: 'ORDER', orderId: order.id });
        });

        test('not once the shop accepted it, nor once they said they paid', async () => {
            const { order } = await world.buy(ama, shop.biz, [[bag, 1]]);
            await world.call(packer, 'post', `/business-os/shop/orders/${order.id}/stage`, { stage: 'ACCEPTED' });
            expect((await drop(order)).body.code).toBe('ORDER_ACCEPTED');
            const paid = await world.buy(ama, shop.biz, [[bag, 1]]);
            // Orders placed before shop acceptance was introduced can have proof but no stage.
            await world.db.businessOrder.update({ where: { id: paid.order.id }, data: { awaitingShop: false } });
            await world.pay(ama, shop.owner, paid.order, '45.00');
            expect((await drop(paid.order)).body.code).toBe('PAYMENT_SENT');
            expect((await row(paid.order)).status).toBe('AWAITING_PAYMENT');
        });

        test('accepting and cancelling at the same moment: one wins', async () => {
            const { order } = await world.buy(ama, shop.biz, [[bag, 1]]);
            const [step, dropped] = await Promise.all([
                world.call(packer, 'post', `/business-os/shop/orders/${order.id}/stage`, { stage: 'ACCEPTED' }), drop(order),
            ]);
            expect([step.status, dropped.status].sort()).toEqual([200, 409]);
            const now = await row(order);
            expect(now.status === 'CANCELLED' ? now.shopStage : 'ACCEPTED').toBe(now.shopStage);
        });
    });
});
