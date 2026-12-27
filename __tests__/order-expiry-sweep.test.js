const { BusinessOrderStatus } = require('@prisma/client');
const sweep = require('../services/orderExpiryService');

const MIN = 60 * 1000;
const now = new Date('2026-12-17T12:00:00Z');

// A stub that, like Prisma, refuses status values the schema does not have.
const assertStatus = (v) => { if (v && !BusinessOrderStatus[v]) throw new Error(`bad status ${v}`); };

function makeDb(orders, { escrowStatus = 'DRAFT' } = {}) {
    const state = { orders: orders.map((o) => ({ ...o })), escrow: { status: escrowStatus }, tickets: [] };
    const db = {
        $queryRaw: jest.fn(async () => [{ id: 'o1' }]),
        $executeRaw: jest.fn(async () => 1),
        shopReceipt: { findUnique: jest.fn(async () => null) },
        orderExpirySetting: { findMany: jest.fn(async () => []) },
        businessOrder: {
            findMany: jest.fn(async () => state.orders.filter((o) => o.status === 'AWAITING_PAYMENT')),
            updateMany: jest.fn(async ({ where, data }) => {
                assertStatus(where.status); assertStatus(data.status);
                const o = state.orders.find((x) => x.id === where.id && x.status === where.status);
                if (!o) return { count: 0 };
                Object.assign(o, data); return { count: 1 };
            }),
        },
        smartEscrow: {
            updateMany: jest.fn(async ({ where, data }) => {
                if (state.escrow.status !== where.status) return { count: 0 };
                state.escrow.status = data.status; return { count: 1 };
            }),
            findUnique: jest.fn(async () => ({ status: state.escrow.status })),
        },
        ticket: { updateMany: jest.fn(async () => { state.tickets.push(1); return { count: 1 }; }) },
        $transaction: jest.fn(async (fn) => {
            const snap = JSON.stringify(state);
            try { return await fn(db); } catch (e) { Object.assign(state, JSON.parse(snap)); throw e; }
        }),
    };
    return { db, state };
}

const order = (over = {}) => ({
    id: 'o1', orderRef: 'ORD-1', customerId: 7, escrowId: 'e1', ticketId: 't1', paymentMode: 'ESCROW',
    status: 'AWAITING_PAYMENT', createdAt: new Date(now.getTime() - 30 * MIN),
    expiresAt: new Date(now.getTime() - 10 * MIN), businessProfileId: 'b1',
    businessProfile: { id: 'b1', userId: 99, category: 'FOOD_BEVERAGE' }, ...over,
});

describe('unpaid order sweep', () => {
    test('cancels an overdue unpaid order, expires its escrow, tells both sides', async () => {
        const { db, state } = makeDb([order()]);
        const ns = { sendNotification: jest.fn(async () => ({})) };
        const r = await sweep.sweepUnpaidOrders(db, { notificationService: ns, now });
        expect(r).toMatchObject({ scanned: 1, cancelled: 1, errors: 0 });
        expect(state.orders[0]).toMatchObject({ status: 'CANCELLED', cancelReason: 'UNPAID_TIMEOUT' });
        expect(state.escrow.status).toBe('EXPIRED');
        expect(state.tickets).toHaveLength(1);
        const calls = ns.sendNotification.mock.calls.map((c) => c[0]);
        expect(calls[0]).toMatchObject({ userId: 7, actionPayload: { type: 'ORDER_EXPIRED', reason: 'UNPAID_TIMEOUT' } });
        expect(calls[0].body).toMatch(/not paid in time/);
        expect(calls[1].userId).toBe(99);
    });

    test('is idempotent: a second run does nothing', async () => {
        const { db } = makeDb([order()]);
        const ns = { sendNotification: jest.fn(async () => ({})) };
        await sweep.sweepUnpaidOrders(db, { notificationService: ns, now });
        const again = await sweep.sweepUnpaidOrders(db, { notificationService: ns, now });
        expect(again.cancelled).toBe(0);
        expect(ns.sendNotification).toHaveBeenCalledTimes(2);
    });

    test('a payment that won (escrow FUNDED) is never cancelled', async () => {
        const { db, state } = makeDb([order()], { escrowStatus: 'FUNDED' });
        const ns = { sendNotification: jest.fn() };
        const r = await sweep.sweepUnpaidOrders(db, { notificationService: ns, now });
        expect(r).toMatchObject({ cancelled: 0, skipped: 1 });
        expect(state.orders[0].status).toBe('AWAITING_PAYMENT');
        expect(state.escrow.status).toBe('FUNDED');
        expect(ns.sendNotification).not.toHaveBeenCalled();
    });

    test('rolls the escrow claim back when the order claim loses', async () => {
        const { db, state } = makeDb([order()]);
        db.businessOrder.updateMany.mockImplementationOnce(async () => ({ count: 0 }));
        const r = await sweep.sweepUnpaidOrders(db, { now });
        expect(r.cancelled).toBe(0);
        expect(state.escrow.status).toBe('DRAFT');
    });

    test('the MoMo prompt grace holds a just-expired order for a few minutes', async () => {
        const { db, state } = makeDb([order({ expiresAt: new Date(now.getTime() - 1 * MIN) })]);
        const r = await sweep.sweepUnpaidOrders(db, { now });
        // findMany stub returns it (it filters by status only); the deadline check must skip it.
        expect(r).toMatchObject({ cancelled: 0, skipped: 1 });
        expect(state.orders[0].status).toBe('AWAITING_PAYMENT');
    });

    test('a legacy order with no expiresAt uses createdAt plus its vertical window', async () => {
        const fresh = order({ expiresAt: null, createdAt: new Date(now.getTime() - 10 * MIN) }); // eat 15 min
        const old = order({ id: 'o2', expiresAt: null, createdAt: new Date(now.getTime() - 40 * MIN) });
        const { db, state } = makeDb([fresh, old]);
        const r = await sweep.sweepUnpaidOrders(db, { now });
        expect(r.cancelled).toBe(1);
        expect(state.orders.find((o) => o.id === 'o2').status).toBe('CANCELLED');
        expect(state.orders.find((o) => o.id === 'o1').status).toBe('AWAITING_PAYMENT');
    });

    test('pay-at-store (DIRECT) orders use the long hold, not the pay-now window', async () => {
        const direct = order({ paymentMode: 'DIRECT', escrowId: null, ticketId: null, expiresAt: null,
            createdAt: new Date(now.getTime() - 3 * 60 * MIN) });
        const { db, state } = makeDb([direct]);
        const r = await sweep.sweepUnpaidOrders(db, { now });
        expect(r.cancelled).toBe(0);
        expect(state.orders[0].status).toBe('AWAITING_PAYMENT');
    });

    test('a failing notification never undoes the cancellation', async () => {
        const { db, state } = makeDb([order()]);
        const ns = { sendNotification: jest.fn(async () => { throw new Error('push down'); }) };
        const r = await sweep.sweepUnpaidOrders(db, { notificationService: ns, now });
        expect(r.cancelled).toBe(1);
        expect(state.orders[0].status).toBe('CANCELLED');
    });

    test('acceptance after the scan protects the new payment window', async () => {
        const { db } = makeDb([order({ paymentMode: 'DIRECT', escrowId: null, awaitingShop: true })]);
        db.$queryRaw.mockResolvedValue([{ id: 'o1', awaitingShop: false, expiresAt: new Date(now.getTime() + MIN * 60) }]);
        expect((await sweep.sweepUnpaidOrders(db, { now })).skipped).toBe(1);
        expect(db.businessOrder.updateMany).not.toHaveBeenCalled();
    });

    test('an unanswered request expires without blaming the buyer', async () => {
        const { db, state } = makeDb([order({ paymentMode: 'DIRECT', escrowId: null, awaitingShop: true })]);
        db.$queryRaw.mockResolvedValue([{ id: 'o1', awaitingShop: true }]);
        const ns = { sendNotification: jest.fn(async () => ({})) };
        expect((await sweep.sweepUnpaidOrders(db, { now, notificationService: ns })).cancelled).toBe(1);
        expect(state.orders[0].cancelReason).toBe('NOT_ACCEPTED_TIMEOUT');
        expect(ns.sendNotification.mock.calls[0][0].body).toContain('nothing to pay');
    });

    test.each([2, 3])('proof reaching version %i during the scan stops expiry and notifications', async (version) => {
        const { db, state } = makeDb([order({ paymentMode: 'DIRECT', escrowId: null })]);
        db.shopReceipt.findUnique.mockResolvedValue({ version });
        const ns = { sendNotification: jest.fn() };
        const result = await sweep.sweepUnpaidOrders(db, { notificationService: ns, now });
        expect(result).toEqual({ scanned: 1, cancelled: 0, skipped: 1, errors: 0 });
        expect(db.$queryRaw.mock.calls[0][0].join('')).toContain('FOR UPDATE');
        expect(db.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(db.shopReceipt.findUnique.mock.invocationCallOrder[0]);
        expect(state.orders[0].status).toBe('AWAITING_PAYMENT');
        expect(db.businessOrder.updateMany).not.toHaveBeenCalled();
        expect(db.ticket.updateMany).not.toHaveBeenCalled();
        expect(ns.sendNotification).not.toHaveBeenCalled();
    });

    test('payment instructions without proof do not reserve stock forever', async () => {
        const { db } = makeDb([order({ paymentMode: 'DIRECT', escrowId: null })]);
        db.shopReceipt.findUnique.mockResolvedValue({ version: 1 });
        const ns = { sendNotification: jest.fn() };
        expect((await sweep.sweepUnpaidOrders(db, { now, notificationService: ns })).cancelled).toBe(1);
        expect(ns.sendNotification.mock.calls[0][0].body).toContain('contact the store');
        // The history of the bill says it was let go.
        expect(db.$executeRaw.mock.calls[0].slice(1)).toEqual(expect.arrayContaining(['RELEASED', 'UNPAID_TIMEOUT']));
        expect(ns.sendNotification.mock.calls[1][0].body).toContain('Check your records');
        expect(db.businessOrder.findMany.mock.calls[0][0].where.shopReceipt).toEqual({ isNot: { version: { gte: 2 } } });
    });

    test('scan excludes cash and split orders', async () => {
        const { db } = makeDb([]);
        await sweep.sweepUnpaidOrders(db, { now });
        const where = db.businessOrder.findMany.mock.calls[0][0].where;
        expect(where.OR).toEqual([{ paymentMethod: null }, { paymentMethod: 'AZAMAN_BALANCE' }]);
    });
});
