// =============================================================================
// Shop fulfilment without a database:
//   • the pickup code: six digits, stable per order, different across orders,
//     tied to the server secret; typed codes and scanned QRs are read, junk is
//     not;
//   • the steps a customer sees and the steps staff may take next follow the
//     fulfilment;
//   • a store's own pickup/delivery switches;
//   • the orders room: who may join (orders.view or orders.manage, own
//     business), and the new-order and step events reach the right rooms;
//   • the checkout fingerprint: unchanged for a request without fulfilment,
//     different when the fulfilment or address changes.
// The database-backed walk is shop-fulfilment.pg.test.js.
// =============================================================================
jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../middleware/requirePermission', () => ({
    resolveBusinessContext: jest.fn(),
    resolvePermissions: jest.fn(),
}));

const perms = require('../middleware/requirePermission');
const live = require('../src/sockets/liveChannels');
const service = require('../services/shopFulfilmentService');
const { checkoutFingerprint, orderFingerprint } = require('../utils/storefrontOrderIdentity');

beforeAll(() => { process.env.PICKUP_CODE_SECRET = 'unit-secret'; });

describe('pickup code', () => {
    test('six digits, the same for the same order, different for another', () => {
        const a = service.pickupCodeFor('order-a');
        expect(a).toMatch(/^\d{6}$/);
        expect(service.pickupCodeFor('order-a')).toBe(a);
        const others = new Set(['b', 'c', 'd', 'e', 'f'].map((x) => service.pickupCodeFor(`order-${x}`)));
        expect(others.has(a)).toBe(false);
    });

    test('depends on the server secret', () => {
        const a = service.pickupCodeFor('order-a');
        process.env.PICKUP_CODE_SECRET = 'another-secret';
        expect(service.pickupCodeFor('order-a')).not.toBe(a);
        process.env.PICKUP_CODE_SECRET = 'unit-secret';
    });

    test('without any secret the code is unavailable, never a guessable default', () => {
        const saved = { p: process.env.PICKUP_CODE_SECRET, j: process.env.JWT_SECRET };
        delete process.env.PICKUP_CODE_SECRET;
        delete process.env.JWT_SECRET;
        try {
            expect(() => service.pickupCodeFor('x')).toThrow(expect.objectContaining({ code: 'PICKUP_CODE_UNAVAILABLE' }));
        } finally {
            process.env.PICKUP_CODE_SECRET = saved.p;
            if (saved.j !== undefined) process.env.JWT_SECRET = saved.j;
        }
    });

    test('a new code version gives a new code; version 0 is the original', () => {
        const first = service.pickupCodeFor('order-a');
        expect(service.pickupCodeFor('order-a', 0)).toBe(first);
        const next = service.pickupCodeFor('order-a', 1);
        expect(next).toMatch(/^\d{6}$/);
        expect(next).not.toBe(first);
        expect(service.pickupQrFor('order-a', 1)).toBe(`azaman-pickup:v1:order-a:${next}`);
    });

    test('reads a typed code or a scanned QR, and nothing else', () => {
        expect(service.readPickupInput('123 456')).toEqual({ code: '123456' });
        expect(service.readPickupInput(service.pickupQrFor('ord-1'))).toEqual({ orderId: 'ord-1', code: service.pickupCodeFor('ord-1') });
        for (const junk of ['', null, '12345', '1234567', 'abcdef', 'azaman-pickup:v1:ord-1:12ab56', 'azaman-pickup:v1::123456']) {
            expect(service.readPickupInput(junk)).toBeNull();
        }
    });
});

describe('steps', () => {
    const order = (over) => ({ id: 'o', createdAt: new Date(0), shopStage: null, shopStageAt: null, fulfilment: 'PICKUP', ...over });

    test('an outlet-free request must be accepted once before payment or packing', async () => {
        const row = order({ awaitingShop: true, status: 'AWAITING_PAYMENT', paymentMode: 'DIRECT',
            currency: 'GHS', amountGhs: 45, businessProfileId: 'biz', customerId: 2, businessProfile: { id: 'biz', businessName: 'Market' } });
        const db = {
            businessOrder: { findFirst: async () => ({ ...row }), updateMany: async ({ data }) => {
                Object.assign(row, data);
                return { count: 1 };
            } },
            businessLocation: { groupBy: async () => [] },
            outsidePayment: { findMany: async () => [] },
            shopReceipt: { findMany: async () => [] },
            shopOrderStep: { create: jest.fn() },
            orderExpirySetting: { findMany: async () => [] },
            $transaction: fn => fn(db),
            $queryRaw: jest.fn(async () => []),
            $executeRaw: jest.fn(async () => {
                row.awaitingShop = false;
                row.shopAcceptedAt = new Date();
                return 1;
            }),
        };
        const kitchen = jest.spyOn(require('../services/businessOS/orderTicketService'), 'ticketForOrder').mockResolvedValue(null);
        const args = { businessProfileId: 'biz', orderId: 'o' };
        try {
            expect(await service.customerOrder(db, { userId: 2, orderId: 'o' })).toMatchObject({ pickupCode: null, pickupQr: null });
            expect(await service.staffOrder(db, args)).toMatchObject({ awaitingShop: true, canHandOver: false, nextStages: ['ACCEPTED'] });
            await expect(service.moveStage(db, { ...args, stage: 'PACKED' })).rejects.toMatchObject({ code: 'STAGE_NOT_FORWARD' });
            await expect(service.handOver(db, { ...args, code: '123456' })).rejects.toMatchObject({ code: 'WAITING_FOR_SHOP' });
            expect(await service.moveStage(db, { ...args, stage: 'ACCEPTED' })).toMatchObject({ awaitingShop: false, canStepBack: false });
            await expect(service.stepBack(db, { ...args, from: 'ACCEPTED' })).rejects.toMatchObject({ code: 'PAYMENT_OPEN' });
            await expect(service.moveStage(db, { ...args, stage: 'ACCEPTED' })).rejects.toMatchObject({ code: 'STAGE_NOT_FORWARD' });
            expect(db.$executeRaw).toHaveBeenCalledTimes(1);
        } finally { kitchen.mockRestore(); }
    });

    test('a pickup is ready; a delivery goes out', () => {
        expect(service.stepsFor(order()).map((s) => s.stage)).toEqual(['PLACED', 'ACCEPTED', 'PACKED', 'READY', 'HANDED_OVER']);
        expect(service.stepsFor(order({ fulfilment: 'DELIVERY' })).map((s) => s.stage))
            .toEqual(['PLACED', 'ACCEPTED', 'PACKED', 'OUT_FOR_DELIVERY', 'HANDED_OVER']);
        expect(service.stepsFor(order({ fulfilment: null }))[3].stage).toBe('READY');
    });

    test('only forward, and never straight to handed over', () => {
        expect(service.nextStagesFor(order({ awaitingShop: true }))).toEqual(['ACCEPTED']);
        expect(service.nextStagesFor(order())).toEqual(['ACCEPTED', 'PACKED', 'READY']);
        expect(service.nextStagesFor(order({ shopStage: 'PACKED' }))).toEqual(['READY']);
        expect(service.nextStagesFor(order({ shopStage: 'OUT_FOR_DELIVERY', fulfilment: 'DELIVERY' }))).toEqual([]);
        const steps = service.stepsFor(order({ shopStage: 'PACKED' }));
        expect(steps.map((s) => s.done)).toEqual([true, true, true, false, false]);
    });

    test('payment: held by Azaman, at the store, or still waiting', () => {
        expect(service.paymentOf({ status: 'PAID', escrowId: 'e' })).toBe('PAID');
        expect(service.paymentOf({ status: 'AWAITING_PAYMENT', paymentMode: 'DIRECT', escrowId: null })).toBe('AT_STORE');
        expect(service.paymentOf({ status: 'AWAITING_PAYMENT', paymentMode: 'ESCROW', escrowId: 'e' })).toBe('WAITING');
    });

    test('at the store only when checkout stored DIRECT: an escrow order before its escrow attaches is waiting', () => {
        expect(service.paymentOf({ status: 'AWAITING_PAYMENT', paymentMode: 'ESCROW', escrowId: null })).toBe('WAITING');
        expect(service.paymentOf({ status: 'AWAITING_PAYMENT', paymentMode: null, escrowId: null })).toBe('WAITING');
    });
});

describe('store options', () => {
    test('both by default; a store can turn one off but not both', () => {
        expect(service.storeFulfilmentOptions({})).toEqual({ pickup: true, delivery: true });
        expect(service.storeFulfilmentOptions({ businessMeta: { shopFulfilment: { delivery: false } } })).toEqual({ pickup: true, delivery: false });
        expect(service.storeFulfilmentOptions({ businessMeta: { shopFulfilment: { pickup: false } } })).toEqual({ pickup: false, delivery: true });
        expect(service.storeFulfilmentOptions({ businessMeta: { shopFulfilment: { pickup: false, delivery: false } } })).toEqual({ pickup: true, delivery: false });
    });
});

describe('the orders room', () => {
    const { authorizeBusinessOrders } = live._internal;
    const staffOf = (businessProfileId, permissions) => {
        perms.resolveBusinessContext.mockResolvedValue(businessProfileId ? { businessProfileId } : null);
        perms.resolvePermissions.mockResolvedValue(permissions);
    };

    test('staff who can see orders join their own business room', async () => {
        staffOf('bp1', ['orders.view']);
        await expect(authorizeBusinessOrders({}, 7, {}))
            .resolves.toEqual({ ok: true, rooms: ['biz_bp1_orders'], businessProfileId: 'bp1' });
        // A named store is never answered with another one.
        await expect(authorizeBusinessOrders({ businessProfile: { findUnique: async () => ({ isTesting: false }) } }, 7, { businessProfileId: 'someone-else' }))
            .resolves.toEqual({ ok: false, code: 'FORBIDDEN' });
        staffOf('bp1', ['*']);
        await expect(authorizeBusinessOrders({}, 7)).resolves.toMatchObject({ ok: true });
    });

    test('no orders right, or no business: refused', async () => {
        staffOf('bp1', ['menu.manage']);
        await expect(authorizeBusinessOrders({}, 7)).resolves.toEqual({ ok: false, code: 'FORBIDDEN' });
        staffOf(null, []);
        await expect(authorizeBusinessOrders({}, 7)).resolves.toEqual({ ok: false, code: 'FORBIDDEN' });
    });

    test('a step change reaches staff and the customer, once each', () => {
        const emit = jest.fn();
        const rooms = [];
        const target = { to(room) { rooms.push(room); return target; }, emit };
        live.setLiveIO({ to: (room) => target.to(room) });
        live.emitBusinessOrder('bp1', 42, live.EVENTS.SHOP_ORDER_UPDATED, { orderId: 'o' });
        expect(rooms).toEqual(['biz_bp1_orders', 'user_42']);
        expect(emit).toHaveBeenCalledWith('shop_order_updated', { orderId: 'o' });
        live.setLiveIO(null);
        expect(() => live.emitBusinessOrder('bp1', 42, 'x', {})).not.toThrow();
    });

    test('the new-order buzz carries the final cedi amount, or none for USDC', () => {
        const emit = jest.fn();
        const rooms = [];
        const target = { to(room) { rooms.push(room); return target; }, emit };
        live.setLiveIO({ to: (room) => target.to(room) });
        service.announceNewOrder({
            id: 'o1', orderRef: 'ORD-1', businessProfileId: 'bp1', fulfilment: 'PICKUP',
            currency: 'GHS', amountGhs: '90.00', items: [{}, {}],
        });
        const payload = { orderId: 'o1', orderRef: 'ORD-1', itemCount: 2, fulfilment: 'PICKUP', currency: 'GHS', amount: '90.00' };
        expect(emit).toHaveBeenCalledWith('shop_order_new', payload);
        expect(emit).toHaveBeenCalledWith('storefront:order:new', payload);
        expect(new Set(rooms)).toEqual(new Set(['biz_bp1_orders']));
        emit.mockClear();
        service.announceNewOrder({ id: 'o2', orderRef: 'ORD-2', businessProfileId: 'bp1', currency: 'USDC', amountUsdc: '5', items: [{}] });
        expect(emit).toHaveBeenCalledWith('shop_order_new', expect.objectContaining({ currency: null, amount: null, fulfilment: null }));
        live.setLiveIO(null);
        expect(() => service.announceNewOrder({ id: 'o3', businessProfileId: 'bp1' })).not.toThrow();
    });

    test('join_business_orders answers through the ack', async () => {
        staffOf('bp9', ['orders.manage']);
        const handlers = {};
        const socket = { on: (event, fn) => { handlers[event] = fn; }, join: jest.fn(), leave: jest.fn(), rooms: new Set(['biz_bp9_orders', 'user_1']) };
        live.registerLiveChannelHandlers(socket, { prisma: {}, userId: 3 });
        const ack = jest.fn();
        await handlers.join_business_orders({}, ack);
        expect(socket.join).toHaveBeenCalledWith('biz_bp9_orders');
        expect(ack).toHaveBeenCalledWith({ ok: true, rooms: ['biz_bp9_orders'] });
        handlers.leave_business_orders({}, jest.fn());
        expect(socket.leave).toHaveBeenCalledWith('biz_bp9_orders');
        expect(socket.leave).not.toHaveBeenCalledWith('user_1');
    });
});

describe('checkout fingerprint', () => {
    const body = { items: [{ productId: 'p', quantity: 1 }], paymentMode: 'DIRECT' };

    test('a request without fulfilment keeps its hash; fulfilment and address change it', () => {
        const plain = checkoutFingerprint(body);
        expect(checkoutFingerprint({ ...body, fulfilment: null })).toBe(plain);
        const pickup = checkoutFingerprint({ ...body, fulfilment: 'pickup' });
        expect(pickup).not.toBe(plain);
        const toHome = checkoutFingerprint({ ...body, fulfilment: 'DELIVERY', addressId: 'home' });
        const toWork = checkoutFingerprint({ ...body, fulfilment: 'DELIVERY', addressId: 'work' });
        expect(toHome).not.toBe(toWork);
    });

    test('the single-item order: same rule', () => {
        const one = { productId: 'p', quantity: 1 };
        const plain = orderFingerprint(one);
        expect(orderFingerprint({ ...one, fulfilment: '' })).toBe(plain);
        expect(orderFingerprint({ ...one, fulfilment: 'PICKUP' })).not.toBe(plain);
        expect(orderFingerprint({ ...one, fulfilment: 'DELIVERY', addressId: 'a' }))
            .not.toBe(orderFingerprint({ ...one, fulfilment: 'DELIVERY', addressId: 'b' }));
    });
});
