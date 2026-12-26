/**
 * Additive read fields for the Eat and Shop screens (no database):
 *   - the shared-bill read carries per-line kitchenState, kitchenStateSince
 *     and paidBy;
 *   - a tab line's kitchen state carries the time it reached that state, or
 *     null when the server did not store it;
 *   - the kitchen board takes since/limit, lists SERVED newest first, and
 *     derives a ticket's target time from its dishes;
 *   - the merchant product list carries stockLevel and lowStockAt.
 */
jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { lineKitchenStates } = require('../services/businessOS/kitchenRoutingService');
const { RestaurantOpsService } = require('../services/businessOS/restaurantOpsService');
const sharedBills = require('../services/sharedBillService');
const { merchantStockFields } = require('../services/productStockDisplay');

const T = (iso) => new Date(iso);
const lines = [{ id: 'a', name: 'Suya', quantity: 1 }, { id: 'b', name: 'Jollof', quantity: 1 }, { id: 'c', name: 'Banku', quantity: 1 }];

describe('kitchenStateSince', () => {
    test('each state carries the moment the server stored for it, else null', () => {
        const out = lineKitchenStates(lines, [
            { status: 'PREPARING', sentAt: T('2026-12-14T19:30:00Z'), startedAt: T('2026-12-14T19:42:00Z'), items: [{ dineInTabItemId: 'a', quantity: 1, status: 'PREPARING' }] },
            { status: 'READY', sentAt: T('2026-12-14T19:30:00Z'), readyAt: T('2026-12-14T19:50:00Z'), items: [{ dineInTabItemId: 'b', quantity: 1, status: 'READY' }] },
        ]);
        expect(out[0]).toMatchObject({ kitchenState: 'PREPARING', kitchenStateSince: T('2026-12-14T19:42:00Z') });
        expect(out[1]).toMatchObject({ kitchenState: 'READY', kitchenStateSince: T('2026-12-14T19:50:00Z') });
        expect(out[2]).toMatchObject({ kitchenState: 'NOT_SENT', kitchenStateSince: null });
    });

    test('a moment the server did not store is null, not a guess', () => {
        const [a] = lineKitchenStates(lines, [{ status: 'PREPARING', items: [{ dineInTabItemId: 'a', quantity: 1, status: 'PREPARING' }] }]);
        expect(a).toMatchObject({ kitchenState: 'PREPARING', kitchenStateSince: null });
    });

    test('a split line takes the time of its least advanced part', () => {
        const two = [{ id: 'a', name: 'Suya', quantity: 2 }];
        const [a] = lineKitchenStates(two, [
            { status: 'READY', readyAt: T('2026-12-14T19:50:00Z'), items: [{ dineInTabItemId: 'a', quantity: 1, status: 'READY' }] },
            { status: 'NEW', sentAt: T('2026-12-14T19:45:00Z'), items: [{ dineInTabItemId: 'a', quantity: 1, status: 'NEW' }] },
        ]);
        expect(a).toMatchObject({ kitchenState: 'SENT', kitchenStateSince: T('2026-12-14T19:45:00Z') });
    });
});

describe('shared-bill read', () => {
    const person = (id) => ({ id, username: `u${id}`, displayName: null, profilePictureUrl: null });
    const bill = {
        id: 'bill', subjectType: 'DINE_IN_TAB', subjectId: 'tab', splitMode: 'BY_ITEM', status: 'OPEN', ownerId: 1,
        subtotalGhs: '30.00', taxTotalGhs: '0.00', totalGhs: '30.00', paidGhs: '10.00', paidAt: null,
        shares: [
            { id: 's1', userId: 1, paidById: 2, status: 'PAID', amountGhs: '10.00', paidAt: T('2026-12-14T20:00:00Z'),
              breakdown: [{ itemId: 'a', name: 'Suya', quantity: 1, amountGhs: '10.00', sharedWith: 1 }] },
            { id: 's2', userId: 2, paidById: null, status: 'UNPAID', amountGhs: '20.00', paidAt: null, breakdown: [] },
        ],
    };
    const client = {
        dineInTabGuest: { findMany: jest.fn(async () => [{ userId: 2, joinedAt: T('2026-12-14T19:00:00Z') }]) },
        sharedBill: { findUnique: jest.fn(async () => bill) },
        sharedBillPayment: { findMany: jest.fn(async () => []) },
        sharedBillPayRequest: { findMany: jest.fn(async () => []) },
        user: { findMany: jest.fn(async () => [{ id: 1, username: 'u1', profilePictureUrl: null }, { id: 2, username: 'u2', profilePictureUrl: null }]) },
    };
    const tab = {
        id: 'tab', status: 'FINALIZED', customerId: 1, currency: 'USD', openedAt: T('2026-12-14T19:00:00Z'),
        items: [
            { id: 'a', name: 'Suya', quantity: 1, addedBy: 1, addedAt: T('2026-12-14T19:10:00Z') },
            { id: 'b', name: 'Jollof', quantity: 1, addedBy: 2, addedAt: T('2026-12-14T19:11:00Z') },
        ],
        kitchenOrders: [
            { status: 'PREPARING', startedAt: T('2026-12-14T19:42:00Z'), items: [{ dineInTabItemId: 'a', quantity: 1, status: 'PREPARING' }] },
        ],
    };

    test('each line says who paid its part and how far the kitchen got', async () => {
        const view = await sharedBills.buildDineInView(client, tab, { viewerId: 1, role: 'HOST' });
        const [a, b] = view.items;
        expect(a.kitchenState).toBe('PREPARING');
        expect(a.kitchenStateSince).toEqual(T('2026-12-14T19:42:00Z'));
        expect(a.paidBy).toEqual([{
            person: person(1), payer: person(2), paidByFriend: true, amountGhs: '10.00', paidAt: T('2026-12-14T20:00:00Z'),
        }]);
        expect(b).toMatchObject({ kitchenState: 'NOT_SENT', kitchenStateSince: null, paidBy: [] });
        // The fields that were there are still there.
        expect(a).toEqual(expect.objectContaining({ locked: true, paidForBy: expect.any(Array), sharedByTable: expect.any(Boolean) }));
    });

    test('a tab read without kitchen tickets still answers (NOT_SENT, null)', async () => {
        const view = await sharedBills.buildDineInView(client, { ...tab, kitchenOrders: undefined }, { viewerId: 1, role: 'HOST' });
        expect(view.items[0]).toMatchObject({ kitchenState: 'NOT_SENT', kitchenStateSince: null });
    });
});

describe('kitchen board', () => {
    const row = (over) => ({ id: 'k', businessProfileId: 'biz', status: 'SERVED', ticketNumber: 1, isRush: false, prepTimeMinutes: null, items: [], ...over });
    const stub = (rows) => ({
        kitchenOrder: { findMany: jest.fn(async () => rows) },
        catalogSection: { findMany: jest.fn(async () => []) },
    });

    test('served list is newest handed-over first and takes since and limit', async () => {
        const prisma = stub([row({ id: 'k1' })]);
        await new RestaurantOpsService(prisma).getKDSBoard('biz', { status: 'SERVED', since: '2026-12-14T00:00:00Z', limit: '8' });
        const args = prisma.kitchenOrder.findMany.mock.calls[0][0];
        expect(args.take).toBe(8);
        expect(args.where.servedAt).toEqual({ gte: new Date('2026-12-14T00:00:00Z') });
        expect(args.orderBy[0]).toEqual({ servedAt: { sort: 'desc', nulls: 'last' } });
    });

    test('the board without since or limit asks for no limit, as before', async () => {
        const prisma = stub([]);
        await new RestaurantOpsService(prisma).getKDSBoard('biz', {});
        const args = prisma.kitchenOrder.findMany.mock.calls[0][0];
        expect(args.take).toBeUndefined();
        expect(args.orderBy).toEqual({ ticketNumber: 'asc' });
    });

    test('a bad since or limit is refused', async () => {
        const svc = new RestaurantOpsService(stub([]));
        await expect(svc.getKDSBoard('biz', { since: 'soon' })).rejects.toMatchObject({ code: 'INVALID_INPUT' });
        await expect(svc.getKDSBoard('biz', { limit: '0' })).rejects.toMatchObject({ code: 'INVALID_INPUT' });
        await expect(svc.getKDSBoard('biz', { limit: '500' })).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    });

    test('target time: stored value wins, else the slowest dish, else null; items stay narrow', async () => {
        const dish = (m) => ({ id: 'i', station: 'HOT', product: { preparationMins: m } });
        const prisma = stub([
            row({ id: 'a', status: 'NEW', ticketNumber: 1, prepTimeMinutes: 12, items: [dish(30)] }),
            row({ id: 'b', status: 'NEW', ticketNumber: 2, items: [dish(8), dish(20), dish(null)] }),
            row({ id: 'c', status: 'NEW', ticketNumber: 3, items: [dish(null)] }),
        ]);
        const board = await new RestaurantOpsService(prisma).getKDSBoard('biz', {});
        const byId = Object.fromEntries(board.allOrders.map((o) => [o.id, o]));
        expect(byId.a.targetPrepMinutes).toBe(12);
        expect(byId.b.targetPrepMinutes).toBe(20);
        expect(byId.c.targetPrepMinutes).toBeNull();
        expect(byId.b.prepTimeMinutes).toBeNull();
        expect(byId.b.items[0].product).toBeUndefined();
    });
});

describe('merchant stock level', () => {
    test('untracked is untracked, never zero', () => {
        expect(merchantStockFields({ stockQty: null, lowStockThreshold: 5 })).toEqual({ stockLevel: 'UNTRACKED', lowStockAt: 5 });
    });
    test('out, low and ok follow the owner’s level, or 5 when none', () => {
        expect(merchantStockFields({ stockQty: 0, lowStockThreshold: 3 }).stockLevel).toBe('OUT');
        expect(merchantStockFields({ stockQty: 3, lowStockThreshold: 3 })).toEqual({ stockLevel: 'LOW', lowStockAt: 3 });
        expect(merchantStockFields({ stockQty: 4, lowStockThreshold: 3 }).stockLevel).toBe('OK');
        expect(merchantStockFields({ stockQty: 5, lowStockThreshold: null })).toEqual({ stockLevel: 'LOW', lowStockAt: 5 });
        expect(merchantStockFields({ stockQty: 6, lowStockThreshold: null }).stockLevel).toBe('OK');
        // The owner's own 0 means: no warning before it is gone.
        expect(merchantStockFields({ stockQty: 2, lowStockThreshold: 0 })).toEqual({ stockLevel: 'OK', lowStockAt: 0 });
        expect(merchantStockFields({ stockQty: 0, lowStockThreshold: 0 }).stockLevel).toBe('OUT');
    });
});
