// =============================================================================
// join_business_orders for a person with several businesses, through the real
// business selection and permission resolvers over an in-memory prisma:
//   • a named store is joined only by its owner or its ACTIVE staff with an
//     orders right, and never swapped for the caller's default store;
//   • no store named keeps the default store (business portal, older apps);
//   • a socket follows one store at a time, whatever order answers arrive in.
// =============================================================================
jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const live = require('../src/sockets/liveChannels');

const ME = 7;
const BUSINESSES = [
    { id: 'east', userId: ME, createdAt: 1 },
    { id: 'west', userId: ME, createdAt: 2 },
    { id: 'job', userId: 50, createdAt: 3 },
    { id: 'kitchen', userId: 51, createdAt: 4 },
    { id: 'former', userId: 52, createdAt: 5 },
    { id: 'foreign', userId: 53, createdAt: 6 },
];
const JOBS = [
    { businessProfileId: 'kitchen', userId: ME, status: 'ACTIVE', role: 'STAFF', permissions: ['menu.manage'] },
    { businessProfileId: 'job', userId: ME, status: 'ACTIVE', role: 'STAFF', permissions: ['orders.view'] },
    { businessProfileId: 'former', userId: ME, status: 'TERMINATED', role: 'STAFF', permissions: ['orders.manage'] },
];

const matches = (row, where) => Object.entries(where).every(([k, v]) => row[k] === v);

// `gates[id]` holds back the first lookup of that store until it resolves.
function fakePrisma({ jobs = JOBS, gates = {} } = {}) {
    const profile = async ({ where }) => {
        if (gates[where.id]) await gates[where.id];
        return BUSINESSES.find((b) => matches(b, where)) || null;
    };
    return {
        businessProfile: {
            findFirst: jest.fn(profile),
            findUnique: jest.fn(profile),
            findMany: jest.fn(async ({ where }) => BUSINESSES.filter((b) => matches(b, where))),
        },
        businessEmployee: {
            findFirst: jest.fn(async ({ where }) => {
                const job = jobs.find((j) => matches(j, where));
                return job ? { ...job, businessProfile: { id: job.businessProfileId } } : null;
            }),
            findUnique: jest.fn(async ({ where }) => jobs.find((j) => matches(j, where.businessProfileId_userId)) || null),
        },
    };
}

function connect(prisma = fakePrisma(), userId = ME) {
    const handlers = {};
    const rooms = new Set(['sock-id', `user_${userId}`, 'order_1']);
    const joined = [];
    const socket = {
        connected: true,
        rooms,
        on: (event, fn) => { handlers[event] = fn; },
        join: (room) => { joined.push(room); rooms.add(room); },
        leave: (room) => rooms.delete(room),
    };
    live.registerLiveChannelHandlers(socket, { prisma, userId });
    const call = async (event, ...args) => {
        const ack = jest.fn();
        await handlers[event](...args, ack);
        expect(ack).toHaveBeenCalledTimes(1);
        return ack.mock.calls[0][0];
    };
    return {
        socket, joined,
        board: (id) => call('join_kitchen_board', { businessProfileId: id }),
        leaveBoard: (id) => handlers.leave_kitchen_board({ businessProfileId: id }),
        join: (...args) => call('join_business_orders', ...args),
        leave: (...args) => call('leave_business_orders', ...args),
        stores: () => [...rooms].filter((r) => r.endsWith('_orders')),
        others: () => [...rooms].filter((r) => !r.endsWith('_orders')),
    };
}

const gate = () => {
    let open;
    const promise = new Promise((resolve) => { open = resolve; });
    return { promise, open };
};
const granted = (id) => ({ ok: true, rooms: [`biz_${id}_orders`] });
const FORBIDDEN = { ok: false, code: 'FORBIDDEN' };
const SUPERSEDED = { ok: false, code: 'SUPERSEDED' };

describe('who may join a named store', () => {
    test('outlet-only staff cannot receive business-wide alerts when outlet scoping is enabled', async () => {
        const previous = process.env.ACCESS_OUTLET_SCOPING;
        try {
            process.env.ACCESS_OUTLET_SCOPING = 'on';
            const jobs = JOBS.map(job => ({ ...job, roleAssignments: [{
                locationId: 'branch', businessProfileId: job.businessProfileId,
                role: { name: 'Cashier', permissions: ['orders.view'], businessProfileId: job.businessProfileId },
                grants: [], revokes: [], limits: {},
            }] }));
            const s = connect(fakePrisma({ jobs }));
            await expect(s.join({ businessProfileId: 'east' })).resolves.toEqual(granted('east'));
            await expect(s.join({ businessProfileId: 'job' })).resolves.toEqual(FORBIDDEN);
            expect(s.stores()).toEqual([]);
        } finally {
            if (previous === undefined) delete process.env.ACCESS_OUTLET_SCOPING;
            else process.env.ACCESS_OUTLET_SCOPING = previous;
        }
    });
    test.each(['east', 'west', 'job'])('%s: owned, or an active job with an orders right', async (id) => {
        const s = connect();
        await expect(s.join({ businessProfileId: id })).resolves.toEqual(granted(id));
        expect(s.stores()).toEqual([`biz_${id}_orders`]);
    });

    test.each([
        ['someone else’s store', 'foreign'],
        ['an unknown store', 'nope'],
        ['a job that ended', 'former'],
        ['a job without an orders right', 'kitchen'],
        ['an empty id', ''],
        ['null', null],
        ['a number', 7],
        ['an object', { id: 'east' }],
        ['a list', ['east']],
        ['a padded id', ' east '],
        ['an id that is too long', 'x'.repeat(65)],
    ])('%s is refused and joins nothing', async (_label, id) => {
        const s = connect();
        await expect(s.join({ businessProfileId: id })).resolves.toEqual(FORBIDDEN);
        expect(s.joined).toEqual([]);
        expect(s.stores()).toEqual([]);
    });

    test('a failed lookup is UNAVAILABLE and joins nothing', async () => {
        const prisma = fakePrisma();
        prisma.businessProfile.findFirst.mockRejectedValueOnce(new Error('db down'));
        const s = connect(prisma);
        await expect(s.join({ businessProfileId: 'west' })).resolves.toEqual({ ok: false, code: 'UNAVAILABLE' });
        expect(s.joined).toEqual([]);
    });
});

describe('no store named', () => {
    test.each([['{}', [{}]], ['null', [null]], ['undefined', [undefined]], ['only an ack', []]])(
        '%s joins the default store', async (_label, args) => {
            const s = connect();
            await expect(s.join(...args)).resolves.toEqual(granted('east'));
            expect(s.stores()).toEqual(['biz_east_orders']);
        },
    );

    test('two joins at once both succeed, and a leave with {} leaves', async () => {
        const s = connect();
        await expect(Promise.all([s.join({}), s.join({})])).resolves.toEqual([granted('east'), granted('east')]);
        await expect(s.leave({})).resolves.toEqual({ ok: true });
        expect(s.stores()).toEqual([]);
        expect(s.others()).toEqual(['sock-id', 'user_7', 'order_1']);
    });

    test('works without an ack', async () => {
        const handlers = {};
        const join = jest.fn();
        live.registerLiveChannelHandlers(
            { on: (e, fn) => { handlers[e] = fn; }, join, leave: jest.fn(), rooms: new Set() },
            { prisma: fakePrisma(), userId: ME },
        );
        await handlers.join_business_orders({});
        expect(join).toHaveBeenCalledWith('biz_east_orders');
        expect(() => handlers.leave_business_orders()).not.toThrow();
    });
});

describe('one store at a time', () => {
    test('naming another store leaves the last one and no other room', async () => {
        const s = connect();
        await s.join({ businessProfileId: 'east' });
        await s.join({ businessProfileId: 'west' });
        expect(s.stores()).toEqual(['biz_west_orders']);
        expect(s.others()).toEqual(['sock-id', 'user_7', 'order_1']);
    });

    test('the last store is left before the next is authorised, and stays left on a refusal', async () => {
        const slow = gate();
        const s = connect(fakePrisma({ gates: { foreign: slow.promise } }));
        await s.join({ businessProfileId: 'east' });
        const next = s.join({ businessProfileId: 'foreign' });
        expect(s.stores()).toEqual([]);
        slow.open();
        await expect(next).resolves.toEqual(FORBIDDEN);
        expect(s.stores()).toEqual([]);
    });

    test('joining again after the right was removed leaves the room', async () => {
        const jobs = JOBS.map((j) => ({ ...j }));
        const s = connect(fakePrisma({ jobs }));
        await s.join({ businessProfileId: 'job' });
        jobs.find((j) => j.businessProfileId === 'job').permissions = [];
        await expect(s.join({ businessProfileId: 'job' })).resolves.toEqual(FORBIDDEN);
        expect(s.stores()).toEqual([]);
    });
});

describe('answers out of order', () => {
    test('a slow store does not replace the one picked after it', async () => {
        const slow = gate();
        const s = connect(fakePrisma({ gates: { east: slow.promise } }));
        const first = s.join({ businessProfileId: 'east' });
        await s.leave({ businessProfileId: 'east' });
        await expect(s.join({ businessProfileId: 'west' })).resolves.toEqual(granted('west'));
        slow.open();
        await expect(first).resolves.toEqual(SUPERSEDED);
        expect(s.joined).toEqual(['biz_west_orders']);
        expect(s.stores()).toEqual(['biz_west_orders']);
    });

    test('A, B, then A again: only the latest A counts', async () => {
        const slow = gate();
        const s = connect(fakePrisma({ gates: { east: slow.promise } }));
        const first = s.join({ businessProfileId: 'east' });
        const second = s.join({ businessProfileId: 'west' });
        const third = s.join({ businessProfileId: 'east' });
        slow.open();
        await expect(Promise.all([first, second, third])).resolves.toEqual([SUPERSEDED, SUPERSEDED, granted('east')]);
        expect(s.stores()).toEqual(['biz_east_orders']);
    });

    test('a leave, or a closed socket, cancels a join still being checked', async () => {
        for (const stop of [(s) => s.leave({}), (s) => { s.socket.connected = false; }]) {
            const slow = gate();
            const s = connect(fakePrisma({ gates: { west: slow.promise } }));
            const pending = s.join({ businessProfileId: 'west' });
            await stop(s);
            slow.open();
            await expect(pending).resolves.toEqual(SUPERSEDED);
            expect(s.joined).toEqual([]);
        }
    });

    test('a late leave for the old store keeps the new one', async () => {
        const s = connect();
        await s.join({ businessProfileId: 'west' });
        await s.leave({ businessProfileId: 'east' });
        expect(s.stores()).toEqual(['biz_west_orders']);
        await s.leave({ businessProfileId: 'west' });
        expect(s.stores()).toEqual([]);
    });
});

describe('kitchen board invalidation for one selected workplace', () => {
    test('an explicit second job works and a refused switch clears the first room', async () => {
        const jobs = JOBS.map(j => j.businessProfileId === 'kitchen'
            ? { ...j, permissions: ['restaurant.kitchen.view'] } : j);
        const c = connect(fakePrisma({ jobs }));
        expect(await c.board('kitchen')).toEqual({ ok: true, businessProfileId: 'kitchen' });
        expect(c.socket.rooms.has('kitchen_board:kitchen')).toBe(true);
        for (const id of ['job', 'former', 'foreign', '', null, undefined, 'bad id']) {
            expect(await c.board(id)).toEqual(FORBIDDEN);
            expect([...c.socket.rooms].some(r => r.startsWith('kitchen_board:'))).toBe(false);
        }
    });

    test('a slow join cannot outlive a switch, a leave or a disconnect', async () => {
        for (const action of ['switch', 'leave', 'disconnect']) {
            const pending = gate();
            const c = connect(fakePrisma({ gates: { east: pending.promise } }));
            const old = c.board('east');
            if (action === 'switch') {
                await c.board('west');
                c.leaveBoard('east');
            } else if (action === 'leave') c.leaveBoard('east');
            else c.socket.connected = false;
            pending.open();
            expect(await old).toEqual(SUPERSEDED);
            expect(c.joined).toEqual(action === 'switch' ? ['kitchen_board:west'] : []);
            expect(c.socket.rooms.has('kitchen_board:west')).toBe(action === 'switch');
        }
    });

    test('only a workplace identifier is emitted for a new or changed ticket', () => {
        const sent = [];
        const previous = live.getLiveIO();
        live.setLiveIO({ to: room => ({ emit: (event, data) => sent.push({ room, event, data }) }) });
        try {
            for (const event of [live.EVENTS.KDS_NEW_ORDER, live.EVENTS.KDS_ORDER_UPDATED, live.EVENTS.KDS_PASS_READY]) {
                live.emitKitchen('east', null, event, { order: { id: 'private' } });
            }
            const signal = { room: 'kitchen_board:east', event: 'kitchen_board_changed', data: { businessProfileId: 'east' } };
            expect(sent.filter(r => r.room === signal.room)).toEqual([signal, signal]);
        } finally { live.setLiveIO(previous); }
    });
});
