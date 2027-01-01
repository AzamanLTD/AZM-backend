'use strict';

/**
 * "Something is wrong with this order" on real PostgreSQL: who may ask and when,
 * one answer, money agreed to go back, and the shelf corrected once.
 */
let mockUuid = 0;
jest.mock('uuid', () => ({ v4: () => `problem-${Date.now()}-${(mockUuid += 1)}` }));

const { openShopApp } = require('./helpers/shopApp');

const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;

run('something is wrong with an order (PostgreSQL)', () => {
    let world; let shop; let other; let ama; let packer; let keeper; let bag; let cap;
    beforeAll(async () => {
        world = await openShopApp((app) => {
            app.use('/api/external-payments', require('../routes/externalPaymentRoutes'));
            app.use('/api/storefront', require('../routes/storefrontCheckoutIntegrityRoutes'));
            app.use('/api/storefront', require('../routes/storefrontRoutes'));
            app.use('/api/business-os', require('../routes/shopFulfilmentRoutes').staffRouter);
            app.use('/api/me', require('../routes/shopFulfilmentRoutes').customerRouter);
        });
        shop = await world.shop();
        other = await world.shop();
        ama = await world.user();
        packer = await world.staff(shop.biz, ['orders.manage']);
        keeper = await world.staff(shop.biz, ['orders.manage', 'orders.refund']);
    }, 120000);
    afterAll(() => world?.close(), 120000);
    beforeEach(async () => {
        bag = await world.product(shop.biz, { stockQty: 10 });
        cap = await world.product(shop.biz, { stockQty: 5, name: 'Cap', price: '20.00' });
    });

    const ask = (order, body = {}, who = ama) => world.call(who, 'post', `/me/shop-orders/${order.id}/problem`, { what: 'DAMAGED', wants: 'EXCHANGE', ...body });
    const withdraw = (order, problem, who = ama) => world.call(who, 'delete', `/me/shop-orders/${order.id}/problem?problemId=${problem.id}`);
    const answer = (problem, body, who = keeper) => world.call(who, 'post', `/business-os/shop/problems/${problem.id}/answer`, body);
    const goods = (problem, body, who = packer) => world.call(who, 'post', `/business-os/shop/problems/${problem.id}/goods`, body);
    /** Paid, with the request open on it. */
    const paidAndAsked = async (lines, body) => {
        const { order } = await world.buy(ama, shop.biz, lines);
        await world.accept(shop.owner, order);
        await world.pay(ama, shop.owner, order, String(order.amountGhs));
        const res = await ask(order, body);
        expect(res.status).toBe(200);
        return { order, problem: res.body.order.problems[0], view: res.body.order };
    };

    test('only once it is paid or handed over, only by its customer, and one at a time', async () => {
        const { order } = await world.buy(ama, shop.biz, [[bag, 2]]);
        expect((await ask(order)).body.code).toBe('NOT_YET');
        await world.accept(shop.owner, order);
        await world.pay(ama, shop.owner, order, '90.00');
        expect((await ask(order, {}, await world.user())).status).toBe(404);
        expect((await ask(order, { what: 'NOPE' })).body.code).toBe('WHAT_REQUIRED');
        expect((await ask(order, { what: 'OTHER' })).body.code).toBe('NOTE_REQUIRED');
        expect((await ask(order, { lines: [{ itemId: 'someone-elses', quantity: 1 }] })).body.code).toBe('LINES_INVALID');
        const item = (await world.db.businessOrderItem.findFirst({ where: { orderId: order.id } })).id;
        expect((await ask(order, { lines: [{ itemId: item, quantity: 3 }] })).body.code).toBe('QUANTITY_INVALID');
        await world.settle();
        world.forget();
        const both = await Promise.all([ask(order, { note: 'The zip is broken', lines: [{ itemId: item, quantity: 1 }] }), ask(order)]);
        expect(both.map((r) => r.status)).toEqual([200, 200]);
        expect(both.map((r) => r.body.already).sort()).toEqual([false, true]);
        expect(await world.db.shopOrderProblem.count({ where: { orderId: order.id } })).toBe(1);
        await world.until(() => world.notices.length >= 3);
        // The owner and both people who work on orders, once each; the tap opens the order.
        expect(world.notices.map((n) => n.userId).sort()).toEqual([shop.owner.id, packer.id, keeper.id].sort());
        expect(world.notices[0].actionPayload).toMatchObject({ opens: 'ORDER', orderId: order.id, businessId: shop.biz.id });
    });

    test('the shop reads what waits; another shop does not', async () => {
        const { problem } = await paidAndAsked([[bag, 1]], { note: 'Torn' });
        const { body } = await world.call(packer, 'get', '/business-os/shop/problems');
        expect(body.problems.find((p) => p.id === problem.id)).toMatchObject({ what: 'DAMAGED', wants: 'EXCHANGE', note: 'Torn', status: 'OPEN', lines: [{ name: expect.stringContaining('Bag'), quantity: 1 }] });
        expect((await world.call(other.owner, 'get', '/business-os/shop/problems')).body.problems).toEqual([]);
        expect((await answer(problem, { answer: 'EXCHANGE' }, other.owner)).status).toBe(404);
        expect((await goods(problem, { back: [] }, other.owner)).status).toBe(404);
    });

    test('no needs a reason, and the customer reads it', async () => {
        const { problem, order } = await paidAndAsked([[bag, 1]]);
        expect((await answer(problem, { answer: 'REFUSED' })).body.code).toBe('NOTE_REQUIRED');
        await world.settle();
        world.forget();
        const res = await answer(problem, { answer: 'REFUSED', note: 'It was used' });
        expect(res.body.order.problems[0]).toMatchObject({ status: 'REFUSED', answer: { note: 'It was used', amountGhs: null } });
        expect((await answer(problem, { answer: 'EXCHANGE' })).body.code).toBe('ALREADY_ANSWERED');
        expect((await goods(problem, { back: [] })).body.code).toBe('NOT_AGREED');
        await world.until(() => world.notices.length);
        expect(world.notices).toHaveLength(1);
        expect(world.notices[0]).toMatchObject({ userId: ama.id, actionPayload: { action: 'OPEN_ORDER', orderId: order.id } });
        expect(world.notices[0].body).toContain('It was used');
        // Answered, so the customer may ask again.
        expect((await ask(order, { note: 'It was not' })).body.already).toBe(false);
    });

    test('money back is owed like any refund: exact, once, never more than was paid, and only with the right', async () => {
        const { problem, order } = await paidAndAsked([[bag, 2]], { wants: 'MONEY_BACK' });
        expect((await answer(problem, { answer: 'MONEY_BACK', amountGhs: '30.00' }, packer)).status).toBe(403);
        for (const amountGhs of [undefined, '0', '-5', '12.345', 'ten']) {
            expect((await answer(problem, { answer: 'MONEY_BACK', amountGhs })).body.code).toBe('AMOUNT_INVALID');
        }
        expect((await answer(problem, { answer: 'MONEY_BACK', amountGhs: '90.01' })).body.code).toBe('TOO_MUCH_BACK');
        const both = await Promise.all([answer(problem, { answer: 'MONEY_BACK', amountGhs: '30.50' }), answer(problem, { answer: 'MONEY_BACK', amountGhs: '30.50' })]);
        expect(both.map((r) => r.status)).toEqual([200, 200]);
        expect(both.map((r) => r.body.already).sort()).toEqual([false, true]);
        const row = await world.db.outsidePayment.findUnique({ where: { kind_billId: { kind: 'ORDER', billId: order.id } } });
        expect(row).toMatchObject({ status: 'CONFIRMED', refundState: 'OWED' });
        expect(row.refundAmount.toFixed(2)).toBe('30.50');
        // A second request adds to it, up to what was paid.
        const again = (await ask(order, { wants: 'MONEY_BACK' })).body.order.problems[0];
        expect((await answer(again, { answer: 'MONEY_BACK', amountGhs: '59.51' })).body.code).toBe('TOO_MUCH_BACK');
        expect((await answer(again, { answer: 'MONEY_BACK', amountGhs: '59.50' })).status).toBe(200);
        expect((await world.db.outsidePayment.findUnique({ where: { id: row.id } })).refundAmount.toFixed(2)).toBe('90.00');
    });

    test('an exchange cannot spend a different outlet’s last unit or count the return twice', async () => {
        const { problem, view } = await paidAndAsked([[bag, 1]]);
        await answer(problem, { answer: 'EXCHANGE' });
        const elsewhere = await world.db.businessLocation.create({
            data: { businessProfileId: shop.biz.id, label: 'Other outlet', address: 'Tema' },
        });
        const last = await world.product(shop.biz, { locationId: elsewhere.id, stockQty: 1 });
        const back = [{ itemId: view.items[0].id, quantity: 1 }];
        const refused = await goods(problem, { back, given: [{ productId: last.id, quantity: 1 }] });
        expect(refused.status).toBe(409);
        expect(refused.body.code).toBe('NOT_AT_THIS_BRANCH');
        expect([await world.stock(bag), await world.stock(last)]).toEqual([9, 1]);
        const retry = await goods(problem, { back, given: [{ productId: cap.id, quantity: 1 }] });
        expect(retry.status).toBe(200);
        expect([await world.stock(bag), await world.stock(cap)]).toEqual([10, 4]);
        await world.db.businessLocation.update({ where: { id: elsewhere.id }, data: { isActive: false } });
    });

    test('back on the shelf and handed out instead: once, never more than was bought, and written down', async () => {
        const { problem, order, view } = await paidAndAsked([[bag, 2]]);
        expect(await world.stock(bag)).toBe(8);
        const item = view.items[0].id;
        await answer(problem, { answer: 'EXCHANGE' });
        expect((await goods(problem, { back: [{ itemId: item, quantity: 3 }] })).body.code).toBe('QUANTITY_INVALID');
        const foreign = await world.product(other.biz, { stockQty: 5 });
        expect((await goods(problem, { given: [{ productId: foreign.id, quantity: 1 }] })).status).toBe(404);
        // Too many handed out: nothing moves, the returned bag neither.
        expect((await goods(problem, { back: [{ itemId: item, quantity: 1 }], given: [{ productId: cap.id, quantity: 6 }] })).body.code).toBe('INSUFFICIENT_STOCK');
        expect([await world.stock(bag), await world.stock(cap)]).toEqual([8, 5]);

        const body = { back: [{ itemId: item, quantity: 1 }], given: [{ productId: cap.id, quantity: 1 }] };
        const both = await Promise.all([goods(problem, body), goods(problem, body)]);
        expect(both.map((r) => r.status)).toEqual([200, 200]);
        expect(both.map((r) => r.body.already).sort()).toEqual([false, true]);
        expect([await world.stock(bag), await world.stock(cap)]).toEqual([9, 4]);
        expect(both[0].body.order.problems[0].goods).toMatchObject({ back: [{ itemId: item, quantity: 1 }], given: [{ productId: cap.id, name: 'Cap', quantity: 1 }] });
        expect(await world.db.auditLog.count({ where: { action: 'RETAIL_STOCK_ADJUSTED', metadata: { path: ['problemId'], equals: problem.id } } })).toBe(2);

        // The next request about the same order can return only the other bag.
        const next = (await ask(order)).body.order.problems[0];
        await answer(next, { answer: 'EXCHANGE' });
        expect((await goods(next, { back: [{ itemId: item, quantity: 2 }] })).body.code).toBe('QUANTITY_INVALID');
        expect((await goods(next, { back: [{ itemId: item, quantity: 1 }] })).status).toBe(200);
        expect(await world.stock(bag)).toBe(10);
    });

    test('two withdrawals race once and a delayed retry leaves a new request untouched', async () => {
        const { order, problem } = await paidAndAsked([[bag, 1]]);
        const both = await Promise.all([withdraw(order, problem), withdraw(order, problem)]);
        expect(both.map(r => r.status)).toEqual([200, 200]);
        expect(both.map(r => r.body.already).sort()).toEqual([false, true]);
        const next = (await ask(order, { what: 'WRONG_ITEM' })).body.order.problems.find(p => p.status === 'OPEN');
        expect(next.id).not.toBe(problem.id);
        const retry = await withdraw(order, problem);
        expect(retry.status).toBe(200);
        expect(retry.body).toMatchObject({ success: true, already: true });
        expect(retry.body.order.problems).toEqual(expect.arrayContaining([
            expect.objectContaining({ id: problem.id, status: 'WITHDRAWN' }),
            expect.objectContaining({ id: next.id, status: 'OPEN' }),
        ]));
        expect((await withdraw(order, next)).body.already).toBe(false);
    });

    test('an answered request cannot be taken back in place of its replacement', async () => {
        const { order, problem } = await paidAndAsked([[bag, 1]]);
        expect((await answer(problem, { answer: 'REFUSED', note: 'Check the other bag' })).status).toBe(200);
        expect((await ask(order)).body.already).toBe(false);
        const late = await withdraw(order, problem);
        expect(late.status).toBe(409);
        expect(late.body.code).toBe('ALREADY_ANSWERED');
        expect(await world.db.shopOrderProblem.count({ where: { orderId: order.id, status: 'OPEN' } })).toBe(1);
    });

    test('withdrawal rejects an ambiguous or malformed id instead of falling back to the open request', async () => {
        const { order, problem } = await paidAndAsked([[bag, 1]]);
        const id = problem.id;
        for (const query of ['problemId', 'problemId=', 'problemId=bad', 'problemId=%20' + id,
            `problemId=${id}&problemId=${id}`, `problemId[]=${id}`, `problemId=${id}&problemId[]=${id}`, `reportId=${id}`]) {
            const res = await world.call(ama, 'delete', `/me/shop-orders/${order.id}/problem?${query}`);
            expect(res.status).toBe(400);
            expect(res.body.code).toBe('PROBLEM_ID_INVALID');
        }
        expect((await withdraw(order, problem, await world.user())).status).toBe(404);
        const another = await paidAndAsked([[cap, 1]]);
        const wrong = await withdraw(order, another.problem);
        expect(wrong.status).toBe(404);
        expect(wrong.body.code).toBe('REQUEST_NOT_FOUND');
        expect(await world.db.shopOrderProblem.count({ where: { id: { in: [id, another.problem.id] }, status: 'OPEN' } })).toBe(2);
    });

    test('the customer takes it back; then there is nothing to answer', async () => {
        const { problem, order } = await paidAndAsked([[bag, 1]]);
        const gone = await world.call(ama, 'delete', `/me/shop-orders/${order.id}/problem`);
        expect(gone.body).toMatchObject({ already: false, order: { problems: [{ status: 'WITHDRAWN' }] } });
        expect((await answer(problem, { answer: 'EXCHANGE' })).body.code).toBe('ALREADY_ANSWERED');
    });
});
