/**
 * The waiter's floor without a database: the buzz, the cedi running total,
 * the permission catalogue and the route guards.
 */
jest.mock('../utils/firebaseService', () => ({ sendPushNotification: jest.fn(async () => undefined) }));

const buzz = require('../services/dineInWaiterBuzz');
const floor = require('../services/dineInFloorService');
const live = require('../src/sockets/liveChannels');
const { sendPushNotification } = require('../utils/firebaseService');
const { ALL_KEYS, EMPLOYEE_ROLE_TEMPLATES, ROLE_TEMPLATES } = require('../config/permissionTemplates');

function recordingIO() {
    const sent = [];
    const target = (rooms) => ({ to: (room) => target([...rooms, room]), emit: (event, payload) => sent.push({ rooms, event, payload }) });
    return { sent, to: (room) => target([room]) };
}

const ticket = (over = {}) => ({
    id: 'k1',
    businessProfileId: 'eat', locationId: 'north',
    dineInTabId: 'tab1',
    status: 'READY',
    ticketNumber: 7,
    readyAt: new Date(),
    tableNumber: 'T4',
    items: [{ id: 'i1', dineInTabItemId: 'l1', name: 'Jollof', quantity: 2, status: 'READY' }, { id: 'i2', name: 'Kelewele', quantity: 1, status: 'CANCELLED' }],
    dineInTab: { id: 'tab1', waiterUserId: 42, table: { id: 't4', label: 'T4' }, guestLabel: null },
    ...over,
});

const duty = { userId: 42, locationId: 'north', employee: { userId: 42, businessProfileId: 'eat',
    status: 'ACTIVE', role: 'WAITER', permissions: ['restaurant.floor.serve'] } };
const db = { user: { findUnique: jest.fn(async () => ({ fcmToken: 'tok' })) },
    shift: { findMany: jest.fn(async () => [duty]) } };

test('only the assigned waiter sees a split dish estimate, once all outstanding portions have times', () => {
    const sentAt = new Date('2026-12-22T12:00:00Z');
    const part = prepTimeMinutes => ticket({
        status: 'PREPARING', sentAt, prepTimeMinutes,
        items: [{ id: 'i', status: 'PREPARING', quantity: 1, dineInTabItemId: 'l1' }],
    });
    const line = (pieces, userId = 42) => floor._internal.tableView({
        id: 'tab1', waiterUserId: 42, status: 'OPEN', locationId: 'north',
        items: [{ id: 'l1', name: 'Jollof', quantity: 2 }], kitchenOrders: pieces.map(part),
    }, { userId, names: new Map() }).lines[0];
    expect(line([22, 9]).estimatedReadyAt).toEqual(new Date(+sentAt + 22 * 60000));
    expect(line([null, 9]).estimatedReadyAt).toBeNull();
    expect(line([9, null]).estimatedReadyAt).toBeNull();
    expect(line([9, 22], 7).estimatedReadyAt).toBeNull();
});

describe('the waiter\'s buzz', () => {
    let io;
    beforeEach(() => {
        io = recordingIO();
        live.setLiveIO(io);
        buzz._internal.sent.clear();
        sendPushNotification.mockClear();
    });
    afterAll(() => live.setLiveIO(null));

    test('estimate invalidation checks duty, branch and the exact committed ticket without sending a push', async () => {
        const target = { id: 'k1', businessProfileId: 'eat', locationId: 'north', updatedAt: new Date() };
        const findFirst = jest.fn(async () => ({ dineInTab: { waiterUserId: 42 } }));
        const notify = (changes = {}) => buzz.estimateChanged({ ...db, kitchenOrder: { findFirst } }, { ...target, ...changes });
        db.shift.findMany.mockResolvedValueOnce([]);
        await notify();
        await notify({ locationId: 'south' });
        expect(findFirst).not.toHaveBeenCalled();
        findFirst.mockResolvedValueOnce(null);
        await notify();
        expect(io.sent).toEqual([]);
        await notify();
        expect(findFirst).toHaveBeenLastCalledWith({
            where: {
                ...target, status: { in: ['NEW', 'PREPARING'] }, prepTimeMinutes: { gt: 0 },
                dineInTab: { is: {
                    businessProfileId: 'eat', locationId: 'north', status: 'OPEN', waiterUserId: { in: [42] },
                } },
            },
            select: { dineInTab: { select: { waiterUserId: true } } },
        });
        expect(io.sent).toEqual([{
            rooms: ['user_42'], event: 'waiter_estimate_changed', payload: { businessProfileId: 'eat' },
        }]);
        expect(sendPushNotification).not.toHaveBeenCalled();
        findFirst.mockRejectedValueOnce(new Error('offline'));
        await expect(notify()).resolves.toBeUndefined();
        expect(io.sent).toHaveLength(1);
    });

    test('neither socket nor push reaches a waiter off duty or on another floor', async () => {
        db.shift.findMany.mockResolvedValueOnce([]);
        await buzz.buzzWaiters(db, [ticket()]);
        await buzz.buzzWaiters(db, [ticket({ locationId: 'south' })]);
        expect(io.sent).toEqual([]);
        expect(sendPushNotification).not.toHaveBeenCalled();
    });

    test('a ready ticket buzzes the table\'s waiter once, by name of the dishes', async () => {
        await buzz.buzzWaiters(db, [ticket()]);
        await buzz.buzzWaiters(db, [ticket()]);
        expect(io.sent).toHaveLength(1);
        expect(io.sent[0]).toMatchObject({ rooms: ['user_42'], event: 'waiter_pass_ready' });
        expect(io.sent[0].payload).toMatchObject({ businessProfileId: 'eat', tabId: 'tab1', tableLabel: 'T4', text: 'T4: Jollof x2 ready', lines: [{ itemId: 'i1', name: 'Jollof', quantity: 2 }] });
        expect(sendPushNotification).toHaveBeenCalledTimes(1);
        expect(sendPushNotification).toHaveBeenCalledWith('tok', 'Ready on the pass', 'T4: Jollof x2 ready', { type: 'WAITER_PASS_READY', tabId: 'tab1', orderId: 'k1' });
    });

    test('nobody is buzzed for a table without a waiter, an old READY, or a counter order', async () => {
        await buzz.buzzWaiters(db, [
            ticket({ dineInTab: { id: 'tab1', waiterUserId: null, table: null } }),
            ticket({ id: 'k2', readyAt: new Date(Date.now() - 5 * 60 * 1000) }),
            ticket({ id: 'k3', dineInTabId: null, dineInTab: null }),
        ]);
        expect(io.sent).toEqual([]);
        expect(sendPushNotification).not.toHaveBeenCalled();
    });

    test('a new dish waiting for confirmation buzzes the waiter; an old pending ticket does not', async () => {
        await buzz.buzzWaiters(db, [ticket({ id: 'p1', status: 'PENDING' }), ticket({ id: 'p2', status: 'PENDING' })], { created: new Set(['p1']) });
        expect(io.sent).toHaveLength(1);
        expect(io.sent[0]).toMatchObject({ event: 'waiter_confirm_needed', payload: { orderId: 'p1', text: 'T4: Jollof x2 waiting for you to confirm' } });
    });

    test('a failing push never throws', async () => {
        sendPushNotification.mockRejectedValueOnce(new Error('fcm down'));
        await expect(buzz.buzzWaiters(db, [ticket()])).resolves.toBeUndefined();
        expect(io.sent).toHaveLength(1);
    });
});

describe('cedi running total', () => {
    const { runningTotalGhs } = floor._internal;
    test('sums cedi lines exactly', () => {
        expect(runningTotalGhs({ currency: 'GHS', items: [{ lineTotalGhs: '35.10' }, { lineTotalGhs: 0.2 }, { lineTotalGhs: '70.00' }] })).toBe('105.30');
        expect(runningTotalGhs({ currency: 'GHS', items: [] })).toBe('0.00');
    });
    test('a USDC tab, or a cedi line without an amount, is unknown (null), never 0', () => {
        expect(runningTotalGhs({ currency: null, items: [{ lineTotalGhs: null }] })).toBeNull();
        expect(runningTotalGhs({ currency: 'GHS', items: [{ lineTotalGhs: '1.00' }, { lineTotalGhs: null }] })).toBeNull();
    });
});

describe('waiter rights', () => {
    test('the new keys are in the catalogue and in the waiter and manager templates, not the chef\'s or cashier\'s', () => {
        expect(ALL_KEYS).toEqual(expect.arrayContaining(['restaurant.floor.serve', 'restaurant.floor.assign']));
        expect(EMPLOYEE_ROLE_TEMPLATES.WAITER.permissions).toContain('restaurant.floor.serve');
        expect(EMPLOYEE_ROLE_TEMPLATES.WAITER.permissions).not.toContain('restaurant.floor.assign');
        expect(ROLE_TEMPLATES.SERVER.permissions).toContain('restaurant.floor.serve');
        for (const role of ['MANAGER', 'SUPERVISOR']) {
            expect(EMPLOYEE_ROLE_TEMPLATES[role].permissions).toEqual(expect.arrayContaining(['restaurant.floor.serve', 'restaurant.floor.assign']));
        }
        expect(EMPLOYEE_ROLE_TEMPLATES.CHEF.permissions).not.toContain('restaurant.floor.serve');
        expect(EMPLOYEE_ROLE_TEMPLATES.CASHIER.permissions).not.toContain('restaurant.floor.serve');
    });
    test('canServe / canAssign', () => {
        expect(floor.canServe(['restaurant.floor.serve'])).toBe(true);
        expect(floor.canServe(['restaurant.dinein.manage'])).toBe(true);
        expect(floor.canServe(['restaurant.kitchen.manage'])).toBe(false);
        expect(floor.canAssign(['*'])).toBe(true);
        expect(floor.canAssign(['restaurant.floor.serve'])).toBe(false);
    });
    test('every floor route is guarded; assign needs restaurant.floor.assign', () => {
        const fs = require('fs');
        const src = fs.readFileSync(require.resolve('../routes/dineInRoutes.js'), 'utf8');
        const lines = src.split('\n').filter((l) => /router\.(get|post)\('\/floor/.test(l));
        // 16 with taking a dish off, holding a course and firing it.
        expect(lines.filter(l => !l.includes('/floor/handovers'))).toHaveLength(16);
        expect(lines.filter(l => l.includes('/floor/handovers')).map(l => l.trim())).toEqual([
            "router.get('/floor/handovers', protect, kybGate, floorServe, floor.handovers);",
            "router.post('/floor/handovers', protect, kybGate, floorServe, floor.offerHandover);",
            "router.post('/floor/handovers/:id', protect, kybGate, floorServe, floor.decideHandover);",
        ]);
        expect(lines.some(l => l.includes("'/floor/attention'") && l.includes('floorServe, floor.attention'))).toBe(true);
        for (const l of lines) {
            expect(l).toMatch(/protect, kybGate, (floorServe|floorAssign),/);
        }
        expect(lines.find((l) => l.includes('/assign'))).toMatch(/floorAssign/);
    });
    test('a waiter\'s phone may join the kitchen, tab and table rooms', () => {
        // The rights lists live in liveChannels; a waiter holding only
        // restaurant.floor.serve must not be refused.
        const src = require('fs').readFileSync(require.resolve('../src/sockets/liveChannels.js'), 'utf8');
        for (const name of ['KITCHEN_RIGHTS', 'TAB_RIGHTS', 'TABLE_RIGHTS']) {
            expect(src).toMatch(new RegExp(`const ${name} = \\[[^\\]]*'restaurant\\.floor\\.serve'`));
        }
    });
});

describe('manager review of table responsibility', () => {
    const controller = require('../controllers/dineInFloorController');
    async function handoff(body) {
        const prisma = {
            dineInTab: {
                updateMany: jest.fn(async () => ({ count: 0 })),
                findFirst: jest.fn(async () => ({ status: 'OPEN', waiterUserId: 99 })),
            },
            user: { findMany: jest.fn(async () => [{ id: 99, username: 'efua' }]) },
        };
        const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
        await controller.assign({ prisma, businessProfileId: 'eat', params: { tabId: 't4' }, user: { id: 7 }, body }, res);
        return { update: prisma.dineInTab.updateMany, res };
    }

    test.each([null, 42])('cannot clear a changed table after seeing waiter %s', async (expectedWaiterUserId) => {
        const { update, res } = await handoff({ waiterUserId: null, expectedWaiterUserId });
        expect(update).toHaveBeenCalledWith(expect.objectContaining({
            where: expect.objectContaining({ businessProfileId: 'eat', id: 't4', waiterUserId: expectedWaiterUserId }),
        }));
        expect(res.status).toHaveBeenCalledWith(409);
        expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'TABLE_ASSIGNMENT_CHANGED' }));
    });

    test.each([0, false, '42', { not: null }])('rejects malformed prior waiter %j before writing', async (expectedWaiterUserId) => {
        const { update, res } = await handoff({ waiterUserId: null, expectedWaiterUserId });
        expect(res.status).toHaveBeenCalledWith(400);
        expect(update).not.toHaveBeenCalled();
    });
});
