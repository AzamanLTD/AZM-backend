'use strict';

jest.mock('../src/config/logger', () => ({ warn: jest.fn(), info: jest.fn() }));
const live = require('../src/sockets/liveChannels');

function connect({ permissions = ['restaurant.menu.view'], status = 'ACTIVE', delay } = {}) {
    const job = { businessProfileId: 'west', status, permissions, role: 'STAFF' };
    const prisma = {
        businessProfile: {
            findFirst: async ({ where }) => {
                if (where.id === 'west' && delay) await delay;
                if (where.id === 'east') return { id: 'east', userId: 7 };
                return where.userId ? null : { userId: 9 };
            },
        },
        businessEmployee: {
            findFirst: async ({ where }) => where.businessProfileId === 'west' && status === 'ACTIVE' ? job : null,
            findUnique: async () => job,
        },
    };
    const rooms = new Set(['user_7']);
    const handlers = {};
    const socket = {
        on: (key, fn) => { handlers[key] = fn; },
        join: (key) => rooms.add(key),
        leave: (key) => rooms.delete(key),
    };
    live.registerLiveChannelHandlers(socket, { prisma, userId: 7 });
    return {
        rooms, socket,
        join: (businessProfileId) => new Promise((resolve) => handlers.join_business_menu({ businessProfileId }, resolve)),
        leave: (businessProfileId) => handlers.leave_business_menu({ businessProfileId }),
    };
}

test('an employee can select their workplace instead of the restaurant they own', async () => {
    const s = connect();
    expect(await s.join('east')).toEqual({ ok: true, businessProfileId: 'east' });
    expect(await s.join('west')).toEqual({ ok: true, businessProfileId: 'west' });
    s.leave('east');
    expect([...s.rooms]).toEqual(['user_7', 'menu:west']);
    s.leave('west');
    expect([...s.rooms]).toEqual(['user_7']);
});

test.each([undefined, '', null, 'a/b', 'nobody', 'x'.repeat(65)])('invalid selection %p drops the old subscription', async (id) => {
    const s = connect();
    await s.join('east');
    expect((await s.join(id)).ok).toBe(false);
    expect([...s.rooms]).toEqual(['user_7']);
});

test.each([{ permissions: [] }, { status: 'SUSPENDED' }])('refuses an ineligible employee', async (options) => {
    expect((await connect(options).join('west')).ok).toBe(false);
});

test.each(['leave', 'switch', 'disconnect'])('a slow answer cannot undo a %s', async (action) => {
    let release;
    const s = connect({ delay: new Promise((resolve) => { release = resolve; }) });
    const pending = s.join('west');
    if (action === 'switch') await s.join('east');
    if (action === 'leave') s.leave('west');
    if (action === 'disconnect') s.socket.connected = false;
    release();
    expect(await pending).toEqual({ ok: false, code: 'SUPERSEDED' });
    expect(s.rooms.has('menu:west')).toBe(false);
    expect(s.rooms.has('menu:east')).toBe(action === 'switch');
});
