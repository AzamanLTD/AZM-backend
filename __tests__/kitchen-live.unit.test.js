// =============================================================================
// Live channels and the per-line kitchen state, without a database.
//   • lineKitchenStates: what the customer's bill says for each dish;
//   • effective hold and routing from the KitchenControl rows;
//   • emits reach the union of rooms once, never throw, and do nothing
//     without a server;
//   • the join handlers answer through the ack and join only what the
//     authoriser allowed; a leave cannot leave another kind of room.
// The database-backed checks (who may join what) are in
// kitchen-routing.pg.test.js.
// =============================================================================
jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const live = require('../src/sockets/liveChannels');
const { lineKitchenStates, normalizeStation, _internal: { effectiveControls, isHeldFor } } = require('../services/businessOS/kitchenRoutingService');

const ticket = (status, items) => ({ status, items });
const part = (dineInTabItemId, quantity, status) => ({ dineInTabItemId, quantity, status });

describe('lineKitchenStates', () => {
    const lines = [{ id: 'a', name: 'Suya', quantity: 2 }, { id: 'b', name: 'Jollof', quantity: 1 }];

    test('a line on no ticket is not sent; a waiting one awaits confirmation; a held one waits for the kitchen', () => {
        expect(lineKitchenStates(lines, []).map((l) => l.kitchenState)).toEqual(['NOT_SENT', 'NOT_SENT']);
        expect(lineKitchenStates(lines, [ticket('PENDING', [part('a', 2, 'PENDING')]), ticket('HELD', [part('b', 1, 'HELD')])])
            .map((l) => l.kitchenState)).toEqual(['AWAITING_CONFIRMATION', 'HELD']);
    });

    test('a line follows its ticket and shows its least advanced part', () => {
        const states = lineKitchenStates(lines, [
            ticket('READY', [part('a', 1, 'READY')]),
            ticket('PREPARING', [part('a', 1, 'NEW'), part('b', 1, 'NEW')]),
        ]);
        expect(states.map((l) => l.kitchenState)).toEqual(['PREPARING', 'PREPARING']);
        expect(lineKitchenStates(lines, [ticket('SERVED', [part('a', 2, 'NEW'), part('b', 1, 'SERVED')])]).map((l) => l.kitchenState))
            .toEqual(['SERVED', 'SERVED']);
    });

    test('part of a line not yet on a ticket keeps it "not sent"; all of it cancelled is unavailable', () => {
        expect(lineKitchenStates(lines, [ticket('NEW', [part('a', 1, 'NEW')])])[0].kitchenState).toBe('NOT_SENT');
        expect(lineKitchenStates(lines, [ticket('CANCELLED', [part('a', 2, 'PENDING')])])[0].kitchenState).toBe('UNAVAILABLE');
        expect(lineKitchenStates(lines, [ticket('NEW', [part('b', 1, 'CANCELLED')])])[1].kitchenState).toBe('UNAVAILABLE');
        expect(lineKitchenStates(lines, [ticket('NEW', [part('a', 1, 'CANCELLED'), part('a', 1, 'NEW')])])[0].kitchenState).toBe('SENT');
    });
});

describe('controls', () => {
    test('no row means CONFIRM and no hold; a business-wide hold covers every branch; a branch hold only its own', () => {
        expect(effectiveControls([], null)).toMatchObject({ kitchenRouting: 'CONFIRM', holdActive: false });
        const rows = [{ scopeKey: '*', kitchenRouting: 'AUTO', holdActive: false }, { scopeKey: 'loc-1', holdActive: true, holdSetById: 7 }];
        expect(effectiveControls(rows, 'loc-1')).toMatchObject({ kitchenRouting: 'AUTO', holdActive: true, businessWide: false, holdSetById: 7 });
        expect(effectiveControls(rows, 'loc-2')).toMatchObject({ holdActive: false });
        expect(effectiveControls([{ scopeKey: '*', holdActive: true }], 'loc-2')).toMatchObject({ holdActive: true, businessWide: true });
        expect(isHeldFor({ businessWide: false, branches: ['loc-1'] }, 'loc-1')).toBe(true);
        expect(isHeldFor({ businessWide: false, branches: ['loc-1'] }, null)).toBe(false);
    });

    test('stations are upper-case short text; blank clears', () => {
        expect(normalizeStation(' grill ')).toBe('GRILL');
        expect(normalizeStation('  ')).toBeNull();
        expect(normalizeStation(null)).toBeNull();
        expect(() => normalizeStation('x'.repeat(51))).toThrow('at most 50');
        expect(() => normalizeStation(5)).toThrow('text');
    });
});

describe('emits', () => {
    afterEach(() => live.setLiveIO(null));

    function recorder({ throws = false } = {}) {
        const sent = [];
        const target = (rooms) => ({
            to: (room) => target([...rooms, room]),
            emit: (event, payload) => { if (throws) throw new Error('down'); sent.push({ rooms, event, payload }); },
        });
        return { sent, to: (room) => target([room]) };
    }

    test('a kitchen event goes once to the business room and the branch room together', () => {
        const io = recorder();
        live.setLiveIO(io);
        live.emitKitchen('biz', 'loc', live.EVENTS.KDS_NEW_ORDER, { order: { id: 'k' } });
        expect(io.sent).toEqual([
            { rooms: ['kitchen_board:biz'], event: 'kitchen_board_changed', payload: { businessProfileId: 'biz' } },
            { rooms: ['biz_biz_kitchen', 'biz_biz_loc_loc_kitchen'], event: 'kds_new_order', payload: { order: { id: 'k' } } }]);
    });

    test('a tab event reaches the tab, its table and its customer; a walk-in has no customer room', () => {
        const io = recorder();
        live.setLiveIO(io);
        live.emitTab({ id: 't', tableId: 'tb', customerId: 9 }, 'tab_kitchen_updated', {});
        live.emitTab({ id: 'w', tableId: null, customerId: null }, 'tab_kitchen_updated', {});
        expect(io.sent.map((e) => e.rooms)).toEqual([['dinein_tab_t', 'dinein_table_tb', 'user_9'], ['dinein_tab_w']]);
    });

    test('without a server nothing happens, and a failing server never throws', () => {
        expect(() => live.emitKitchen('biz', null, 'x', {})).not.toThrow();
        live.setLiveIO(recorder({ throws: true }));
        expect(() => live.emitTrip('trip', {})).not.toThrow();
    });
});

describe('join handlers', () => {
    function fakeSocket() {
        const handlers = {};
        const rooms = new Set(['sock-id', 'user_1']);
        return {
            rooms,
            handlers,
            on: (event, fn) => { handlers[event] = fn; },
            join: (room) => rooms.add(room),
            leave: (room) => rooms.delete(room),
        };
    }

    test('a refused join answers through the ack and joins nothing; an unknown id is not found', async () => {
        const socket = fakeSocket();
        const prisma = { dineInTab: { findUnique: jest.fn(async () => null) } };
        live.registerLiveChannelHandlers(socket, { prisma, userId: 1 });
        const ack = jest.fn();
        await socket.handlers.join_dinein_tab({ tabId: 'nope' }, ack);
        expect(ack).toHaveBeenCalledWith({ ok: false, code: 'NOT_FOUND' });
        await socket.handlers.join_dinein_tab({ tabId: 42 }, ack);
        expect(ack).toHaveBeenLastCalledWith({ ok: false, code: 'NOT_FOUND' });
        expect([...socket.rooms]).toEqual(['sock-id', 'user_1']);
    });

    test('the tab customer joins the tab room; a database failure is UNAVAILABLE, not a crash', async () => {
        const socket = fakeSocket();
        const prisma = { dineInTab: { findUnique: jest.fn(async () => ({ id: 't1', businessProfileId: 'b', customerId: 1 })) } };
        live.registerLiveChannelHandlers(socket, { prisma, userId: 1 });
        const ack = jest.fn();
        await socket.handlers.join_dinein_tab('t1', ack);
        expect(ack).toHaveBeenCalledWith({ ok: true, rooms: ['dinein_tab_t1'] });
        expect(socket.rooms.has('dinein_tab_t1')).toBe(true);

        prisma.dineInTab.findUnique.mockRejectedValueOnce(new Error('db down'));
        await socket.handlers.join_dinein_tab('t2', ack);
        expect(ack).toHaveBeenLastCalledWith({ ok: false, code: 'UNAVAILABLE' });
        // No ack callback: still no crash.
        await expect(socket.handlers.join_dinein_tab('t1')).resolves.toBeUndefined();
    });

    test('an active guest sharing the bill joins the tab room; a removed guest or a stranger is not found', async () => {
        const tab = { id: 't1', businessProfileId: 'b', customerId: 1 };
        const guests = new Map([[2, 'ACTIVE'], [3, 'REMOVED']]);
        const prisma = {
            dineInTab: { findUnique: jest.fn(async () => tab) },
            dineInTabGuest: {
                findUnique: jest.fn(async ({ where }) => {
                    const status = guests.get(where.dineInTabId_userId.userId);
                    return where.dineInTabId_userId.dineInTabId === 't1' && status ? { status } : null;
                }),
            },
            // No staff record for any of these users.
            businessEmployee: { findFirst: jest.fn(async () => null) },
            businessProfile: { findFirst: jest.fn(async () => null), findUnique: jest.fn(async () => null) },
        };
        for (const [userId, expected] of [
            [2, { ok: true, rooms: ['dinein_tab_t1'] }],
            [3, { ok: false, code: 'NOT_FOUND' }],
            [4, { ok: false, code: 'NOT_FOUND' }],
        ]) {
            const socket = fakeSocket();
            live.registerLiveChannelHandlers(socket, { prisma, userId });
            const ack = jest.fn();
            await socket.handlers.join_dinein_tab('t1', ack);
            expect([userId, ack.mock.calls[0][0]]).toEqual([userId, expected]);
            expect(socket.rooms.has('dinein_tab_t1')).toBe(expected.ok);
        }
    });

    test('leaving the kitchen leaves only kitchen rooms', () => {
        const socket = fakeSocket();
        live.registerLiveChannelHandlers(socket, { prisma: {}, userId: 1 });
        ['biz_b_kitchen', 'biz_b_loc_l_kitchen', 'dinein_tab_t'].forEach((r) => socket.rooms.add(r));
        socket.handlers.leave_business_kitchen({ locationId: 'l' });
        expect(socket.rooms.has('biz_b_loc_l_kitchen')).toBe(false);
        expect(socket.rooms.has('biz_b_kitchen')).toBe(true);
        socket.handlers.leave_business_kitchen({});
        expect([...socket.rooms]).toEqual(['sock-id', 'user_1', 'dinein_tab_t']);
    });
});
