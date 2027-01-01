// =============================================================================
// Finding people by phone (Prisma faked, schema-checked).
//
//   • Ghana numbers written locally or with the trunk 0 left in hash to the
//     same value as the E.164 form; other leading zeros are refused.
//   • POST /api/users/discover and the older POST /api/contacts/sync share one
//     visibility rule: verified, discoverable, not deleted, not the caller,
//     not blocked in either direction.
//   • A match carries the caller's own standing: an accepted friend can be
//     opened in chat, anyone else needs a request.
//   • A blocked person cannot clear the block by removing the friendship.
// =============================================================================

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../utils/firebaseService', () => ({ sendPushNotification: jest.fn(async () => true) }));
jest.mock('../middleware/authMiddleware', () => ({
    protect: (req, _res, next) => { req.user = { id: 1, azamanId: 'AZM-000000001' }; next(); },
    adminOnly: (_req, _res, next) => next(),
}));

const express = require('express');
const request = require('supertest');
const { schemaCheckedPrisma } = require('./helpers/schemaCheckedPrisma');
const { hashPhone, normalizeE164 } = require('../services/identity/phoneHash');
const identityController = require('../controllers/identityController');
const friendController = require('../controllers/friendController');
const { protect } = require('../middleware/authMiddleware');

const ME = 1;
const PHONE = '+233244123456';

const member = (over = {}) => ({
    id: 2, azamanId: 'AZM-000000002', username: 'ama', displayName: 'Ama', profilePictureUrl: null,
    phoneHash: hashPhone(PHONE), phoneVerified: true, discoverable: true, isDeleted: false, onboardingStep: 0, ...over,
});

// Applies the where clause the service really sends, so dropping a condition
// from the query makes a hidden person appear here.
function setup({ users = [member()], friendships = [] } = {}) {
    const deleted = [];
    const db = schemaCheckedPrisma({
        user: {
            findUnique: async ({ where }) => users.find(u => u.id === where.id),
            findMany: async ({ where }) => users.filter((u) => Object.entries(where).every(([k, v]) => {
                if (v && Array.isArray(v.in)) return v.in.includes(u[k]);
                if (v && 'not' in Object(v)) return u[k] !== v.not;
                return u[k] === v;
            })),
        },
        friendship: {
            findMany: async ({ where }) => friendships.filter((f) => where.OR.some((c) => (
                c.requesterId === f.requesterId && c.addresseeId.in.includes(f.addresseeId)
            ) || (
                c.addresseeId === f.addresseeId && c.requesterId.in?.includes(f.requesterId)
            ))),
            findUnique: async ({ where }) => friendships.find((f) => f.id === where.id) || null,
            delete: async ({ where }) => { deleted.push(where.id); return {}; },
        },
    });
    const app = express();
    app.use(express.json());
    app.set('prisma', db);
    app.post('/api/users/discover', protect, identityController.discover);
    app.use('/api/contacts', require('../routes/contactRoutes'));
    app.delete('/api/friends/:id', protect, friendController.removeFriend);
    app.get('/api/friends/search', protect, friendController.searchUsers);
    return { app, deleted };
}

const row = (status, over = {}) => ({ id: 'f-1', requesterId: ME, addresseeId: 2, status, ...over });
const discover = async (app, phones = [PHONE]) => {
    const res = await request(app).post('/api/users/discover').send({ phones });
    expect(res.status).toBe(200);
    return res.body.data.matches;
};
const sync = async (app) => {
    const res = await request(app).post('/api/contacts/sync').send({ hashedPhones: [hashPhone(PHONE)] });
    expect(res.status).toBe(200);
    return res.body.matches;
};

describe('Ghana numbers', () => {
    test.each([
        '+233244123456', '233244123456', '00233244123456', '0244123456',
        '024 412 3456', '+233 (0)24 412 3456',
    ])('%s is one number', (raw) => {
        expect(normalizeE164(raw)).toBe(PHONE);
        expect(hashPhone(raw)).toBe(hashPhone(PHONE));
    });

    test.each(['', null, '0', '00', '012345', '02441234567', 'call me'])('%s is refused', (raw) => {
        expect(normalizeE164(raw)).toBeNull();
    });

    test('numbers from other countries are untouched', () => {
        expect(normalizeE164('+44 7700 900123')).toBe('+447700900123');
        expect(normalizeE164('+1 202 555 0143')).toBe('+12025550143');
    });
});

describe('who can be found', () => {
    test('a visible member is found by both routes, in each route\'s own shape', async () => {
        const { app } = setup();
        expect(await discover(app, ['0244123456'])).toEqual([{
            azamanId: 'AZM-000000002', displayName: 'Ama', avatar: null,
            friendshipStatus: null, isFriendRequestSender: false, teamBadge: null,
        }]);
        expect(await sync(app)).toEqual([
            { id: 2, azamanId: 'AZM-000000002', username: 'ama', displayName: 'Ama', profilePictureUrl: null, teamBadge: null },
        ]);
    });

    test.each([
        ['not discoverable', { discoverable: false }],
        ['not verified', { phoneVerified: false }],
        ['verified but still setting up', { onboardingStep: -1 }],
        ['deleted', { isDeleted: true }],
        ['the caller', { id: ME }],
    ])('%s is hidden from both routes', async (_name, over) => {
        const { app } = setup({ users: [member(over)] });
        expect(await discover(app)).toEqual([]);
        expect(await sync(app)).toEqual([]);
    });

    test.each([
        ['by the caller', [row('BLOCKED')]],
        ['by the other person', [row('BLOCKED', { requesterId: 2, addresseeId: ME })]],
        ['beside an accepted row the other way', [
            row('ACCEPTED'), row('BLOCKED', { id: 'f-2', requesterId: 2, addresseeId: ME }),
        ]],
    ])('a block %s hides the pair', async (_name, friendships) => {
        const { app } = setup({ friendships });
        expect(await discover(app)).toEqual([]);
        expect(await sync(app)).toEqual([]);
    });
});

describe('the caller\'s standing with a match', () => {
    test('an accepted friend carries what opens the chat', async () => {
        const { app } = setup({ friendships: [row('ACCEPTED')] });
        expect((await discover(app))[0]).toMatchObject({
            friendshipStatus: 'ACCEPTED', friendshipId: 'f-1', friend: { id: 2, username: 'ama' },
        });
    });

    test.each([[ME, 2, true], [2, ME, false]])('a request from %i to %i', async (requesterId, addresseeId, sender) => {
        const { app } = setup({ friendships: [row('PENDING', { requesterId, addresseeId })] });
        const [match] = await discover(app);
        expect(match).toMatchObject({ friendshipStatus: 'PENDING', isFriendRequestSender: sender, friendshipId: 'f-1' });
        expect(match).not.toHaveProperty('friend');
    });

    test('a declined request reads as no friendship', async () => {
        const { app } = setup({ friendships: [row('REJECTED')] });
        const [match] = await discover(app);
        expect(match.friendshipStatus).toBeNull();
        expect(match).not.toHaveProperty('friendshipId');
    });
});

describe('friend routes', () => {
    function directory({ idMatch = null, blocks = [] } = {}) {
        const searchHandles = jest.fn(async () => []);
        const lookup = jest.fn(async () => idMatch);
        const past = jest.fn(async () => null);
        const db = schemaCheckedPrisma({
            user: {
                findUnique: lookup,
                findMany: async (args) => args.where.AND ? searchHandles(args) : [],
            },
            userBlock: { findMany: async () => blocks },
            pastUsername: { findUnique: past },
            friendship: { findMany: async () => [] },
        });
        const app = express();
        app.set('prisma', db);
        app.get('/search', protect, friendController.searchUsers);
        app.get('/lookup/:azamanId', protect, identityController.lookup);
        return { searchHandles, lookup, past, find: (q) => request(app).get('/search').query({ q }),
            byId: () => request(app).get('/lookup/AZM-000000002') };
    }

    test('pending registration is indistinguishable from an unknown ID through either directory', async () => {
        const pending = directory({ idMatch: member({ onboardingStep: -1 }) });
        const missing = directory();
        expect((await pending.byId().expect(404)).body).toEqual((await missing.byId().expect(404)).body);
        expect((await pending.find('000000002').expect(200)).body).toEqual((await missing.find('000000002').expect(200)).body);
        expect(pending.lookup).toHaveBeenCalledTimes(2);
        for (const [query] of pending.lookup.mock.calls) expect(query.select.onboardingStep).toBe(true);
        expect(pending.searchHandles).not.toHaveBeenCalled();
    });

    test('the registration filter applies to both current and previous usernames before limiting results', async () => {
        const { find, past, searchHandles } = directory();
        past.mockResolvedValueOnce({ userId: 2, leftAt: new Date() });
        await find('oldname').expect(200);
        expect(searchHandles.mock.calls[0][0].where.onboardingStep).toEqual({ not: -1 });
        expect(searchHandles.mock.calls[0][0].where.AND[2].OR).toContainEqual({ id: 2 });
    });

    test.each(['AZM-000000002', '000000002'])('exact ID %s cannot return username substrings', async (input) => {
        const { lookup, searchHandles, past, find } = directory({ idMatch: member({ email: 'never@example.com' }) });
        const res = await find(input).expect(200);
        expect(res.body.users.map(u => u.id)).toEqual([2]);
        expect(res.body.users[0]).not.toHaveProperty('email');
        expect(res.body.users[0]).not.toHaveProperty('onboardingStep');
        expect(lookup.mock.calls[0][0].where).toEqual({ azamanId: 'AZM-000000002' });
        expect(searchHandles).not.toHaveBeenCalled();
        expect(past).not.toHaveBeenCalled();
    });

    test.each([
        [null, []], [member({ id: ME }), []], [member({ isDeleted: true }), []],
        [member(), [{ blockerId: ME, blockedId: 2 }]], [member(), [{ blockerId: 2, blockedId: ME }]],
    ])('missing and hidden ID results do not fall through to a handle search %#', async (idMatch, blocks) => {
        const { find, searchHandles } = directory({ idMatch, blocks });
        const res = await find('AZM-000000002').expect(200);
        expect(res.body.users).toEqual([]);
        expect(searchHandles).not.toHaveBeenCalled();
    });

    test('addresses, full names, malformed values and wildcard patterns never query the directory', async () => {
        const { lookup, searchHandles, past, find } = directory();
        for (const q of ['ama@example.com', 'Ama Mensah', '%%', '@@ama', 'a'.repeat(65)]) {
            const res = await find(q).expect(200);
            expect(res.body.users).toEqual([]);
        }
        await find(['ama', 'kojo']).expect(400);
        expect(searchHandles).not.toHaveBeenCalled();
        expect(lookup).not.toHaveBeenCalled();
        expect(past).not.toHaveBeenCalled();
    });

    test.each([['@Ama_1', 'Ama\\_1'], ['@000000002', '000000002'], ['old-name', 'old-name'], ['Ama', 'Ama']])(
        'handle lookup accepts %s and searches literal text', async (q, literal) => {
            const { find, lookup, searchHandles } = directory();
            await find(q).expect(200);
            expect(lookup).not.toHaveBeenCalled();
            expect(searchHandles.mock.calls[0][0].where.AND[2].OR).toEqual([
                { username: { contains: literal, mode: 'insensitive' } },
            ]);
        },
    );

    test.each([['BLOCKED', 403, []], ['ACCEPTED', 200, ['f-1']]])('removing a %s row answers %i', async (status, code, gone) => {
        const { app, deleted } = setup({ friendships: [row(status)] });
        const res = await request(app).delete('/api/friends/f-1');
        expect(res.status).toBe(code);
        expect(deleted).toEqual(gone);
    });

    test('searching a full phone number is not treated as a user id', async () => {
        const db = schemaCheckedPrisma({
            user: { findUnique: async () => { throw new Error('out of range for Int'); }, findMany: async () => [] },
        });
        const app = express();
        app.set('prisma', db);
        app.get('/search', protect, friendController.searchUsers);
        const res = await request(app).get('/search').query({ q: '233244123456' });
        expect(res.status).toBe(200);
        expect(res.body.users).toEqual([]);
    });
});

test.each([['Ama12', 'https://azaman.tech/invite/Ama12'], [null, 'https://azaman.tech/invite/Kojo_7'], ['AZM-123456789', 'https://azaman.tech/invite/Kojo_7']])('invites use the issued code %s, else the username', async (influencerCode, link) => {
    const { app } = setup({ users: [member(), member({ id: ME, influencerCode, username: 'Kojo_7' })] });
    const result = await request(app).get('/api/contacts/invite').expect(200);
    expect(result.body).toEqual({ success: true, link });
});

test('somebody without a handle of their own invites with their Azaman number', async () => {
    const { app } = setup({ users: [member(), member({ id: ME, influencerCode: null, username: 'member_0123456789ab', azamanId: 'AZM-000012345' })] });
    const result = await request(app).get('/api/contacts/invite').expect(200);
    expect(result.body).toEqual({ success: true, link: 'https://azaman.tech/id/AZM-000012345' });
});
