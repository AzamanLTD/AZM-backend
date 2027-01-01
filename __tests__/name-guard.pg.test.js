/**
 * Names nobody but Azaman may use, on real PostgreSQL and through the real
 * routes (sign-in is stood in for, and Google and Apple are recorded answers).
 *
 * WHAT THIS PROVES
 *   • sign-up, username check and hold, display name, group, Susu, shared
 *     savings, deal, story highlight, business, livery and loyalty names are
 *     refused with a code and a sentence, and nothing is stored;
 *   • an ordinary name goes through each of those routes;
 *   • Google and Apple sign-up with such a name still makes the account, with a
 *     neutral name;
 *   • an admin, someone with a team role, and the business of either may use
 *     these names; when that cannot be read the name is refused;
 *   • someone who already has one keeps it and can save the rest of a profile;
 *   • staff list the stored names that would be refused, and nobody else can.
 */
const request = require('supertest');
const express = require('express');

jest.mock('../middleware/authMiddleware', () => ({
    protect: (req, _res, next) => { req.user = global.__NG_USER__; next(); },
    adminOnly: (_req, _res, next) => next(),
    optionalAuth: (_req, _res, next) => next(),
}));
jest.mock('../middleware/banGuardMiddleware', () => {
    const actual = jest.requireActual('../middleware/banGuardMiddleware');
    return { ...actual, protectActive: (req, _res, next) => { req.user = global.__NG_USER__; next(); } };
});
jest.mock('../utils/firebaseService', () => ({ sendPushNotification: jest.fn(async () => true) }));
jest.mock('firebase-admin/app', () => ({ getApps: () => [{}] }));
jest.mock('firebase-admin/auth', () => ({ getAuth: () => ({ verifyIdToken: async () => global.__NG_TOKEN__ }) }));

const { PrismaClient } = require('@prisma/client');

const url = process.env.TEST_DATABASE_URL;
if (!url) console.warn('[name-guard] TEST_DATABASE_URL not set — skipping.');
const run = url ? describe : describe.skip;

run('names that read as Azaman (real PostgreSQL)', () => {
    const { GroupChatService } = require('../services/groupChatService');
    const SusuService = require('../services/susu/susu.service');
    const { SusuError } = require('../services/susu/errors');
    const TAG = 'ngtest';
    let db;
    let app;
    let seq = 0;

    beforeAll(() => {
        db = new PrismaClient({ datasources: { db: { url } } });
        const target = () => ({ to: target, except: target, emit: () => {} });
        app = express();
        app.use(express.json());
        app.set('prisma', db);
        app.set('socketio', { to: target, in: () => ({ allSockets: async () => new Set() }) });
        app.set('groupChatService', new GroupChatService(db, app.get('socketio'), { sendNotification: async () => {} }));
        const auth = require('../controllers/authController');
        const handles = require('../controllers/handleController');
        const { protect } = require('../middleware/authMiddleware');
        app.post('/api/auth/register', auth.register);
        app.post('/api/auth/sso', require('../controllers/ssoController').ssoLogin);
        app.get('/api/handles/check', handles.checkHandle);
        app.post('/api/handles/hold', handles.holdHandle);
        app.put('/api/users/profile', protect, require('../controllers/profileController').updateProfile);
        app.post('/api/shared-vaults', protect, require('../controllers/sharedVaultController').create);
        app.post('/api/tickets', protect, require('../controllers/ticketController').createTicket);
        app.post('/api/stories/highlights', protect, require('../controllers/storyHighlightController').createHighlight);
        app.post('/api/loyalty/:businessId', protect, require('../controllers/loyaltyController').createProgram);
        app.patch('/api/loyalty/:businessId/:programId', protect, require('../controllers/loyaltyController').updateProgram);
        app.use('/api/group-chats', require('../routes/groupChatRoutes'));
        app.use('/api/business', require('../routes/businessRoutes'));
        app.use('/api/admin', require('../routes/adminRoutes'));
    });

    async function cleanup() {
        const ids = (await db.user.findMany({ where: { email: { startsWith: TAG } }, select: { id: true } })).map((u) => u.id);
        if (ids.length === 0) return;
        const mine = { in: ids };
        await db.loyaltyProgram.deleteMany({ where: { businessProfile: { userId: mine } } });
        await db.businessProfile.deleteMany({ where: { userId: mine } });
        await db.sharedVaultMember.deleteMany({ where: { userId: mine } });
        await db.sharedVault.deleteMany({ where: { creatorId: mine } });
        await db.ticket.deleteMany({ where: { creatorId: mine } });
        await db.friendship.deleteMany({ where: { requesterId: mine } });
        await db.groupChat.deleteMany({ where: { createdById: mine } });
        await db.azamanTeamRole.deleteMany({ where: { userId: mine } });
        await db.handleHold.deleteMany({ where: { deviceId: { startsWith: TAG } } });
        await db.refreshToken.deleteMany({ where: { userId: mine } });
        await db.user.deleteMany({ where: { id: mine } });
    }
    beforeEach(cleanup);
    afterAll(async () => { if (db) { await cleanup(); await db.$disconnect(); } });

    async function seedUser(name, data = {}) {
        seq += 1;
        return db.user.create({
            data: { username: `${TAG}_${name}_${seq}`, email: `${TAG}-${name}-${seq}@t.test`, password: 'x', azamanId: `AZM-${String(700000000 + seq)}`, ...data },
        });
    }
    const as = (user, method, path, body) => {
        global.__NG_USER__ = user;
        const r = request(app)[method](path);
        return body === undefined ? r : r.send(body);
    };
    const refused = (res, code) => {
        expect([res.status, res.body.success, res.body.code]).toEqual([400, false, code]);
        expect(res.body.message).toMatch(/\.$/);
    };

    test('sign-up, the username check and the hold', async () => {
        const join = (username, n = username) => request(app).post('/api/auth/register')
            .send({ username, email: `${TAG}-join-${n}@t.test`.toLowerCase(), password: 'Str0ng!Pass' });
        for (const [username, code] of [['azaman_admin', 'NAME_USES_AZAMAN'], ['AzamanSupport', 'NAME_USES_AZAMAN'], ['admin1', 'NAME_LOOKS_OFFICIAL'],
            ['adm1n', 'NAME_LOOKS_OFFICIAL'], ['admin', 'NAME_RESERVED'], ['kofi_official', 'NAME_LOOKS_OFFICIAL']]) {
            const res = await join(username);
            refused(res, code);
            const check = await request(app).get('/api/handles/check').query({ handle: username });
            // RESERVED is the reason today's app already has words for.
            expect(check.body).toMatchObject({ success: true, available: false, status: 'INVALID', reason: 'RESERVED', code, suggestions: [] });
            const hold = await request(app).post('/api/handles/hold').send({ handle: username, deviceId: `${TAG}-device-0000001` });
            expect([hold.status, hold.body.code, hold.body.reason, hold.body.message]).toEqual([400, 'HANDLE_INVALID', 'RESERVED', res.body.message]);
        }
        expect(await db.user.count({ where: { email: { startsWith: `${TAG}-join` } } })).toBe(0);
        const free = `badminton_${Date.now() % 1e6}`;
        expect((await request(app).get('/api/handles/check').query({ handle: free })).body.status).toBe('AVAILABLE');
        expect((await join(free)).status).toBe(201);
    });

    test('Google and Apple sign-up work whatever name the provider sends', async () => {
        const sign = async (provider, local, name) => {
            const email = `${local}@t.test`;
            global.__NG_TOKEN__ = { uid: `${TAG}-${local}`, email, email_verified: true, name, firebase: { sign_in_provider: `${provider}.com` } };
            const res = await request(app).post('/api/auth/sso').send({ provider, idToken: 'token' });
            return [res.status, res.body.user?.displayName];
        };
        expect(await sign('google', `${TAG}.kofi`, 'Azaman Support')).toEqual([201, null]);
        // An unsafe name must not be replaced with the email prefix. A real later name can fill it.
        expect(await sign('google', `${TAG}.kofi`, 'Kofi Mensah')).toEqual([200, 'Kofi Mensah']);
        expect(await sign('apple', `${TAG}.admin`, 'Kofi \u2714\ufe0f')).toEqual([201, null]);
        expect(await sign('google', `${TAG}.ama`, 'Ama Serwaa')).toEqual([201, 'Ama Serwaa']);
        // A later sign-in fills an empty display name, by the same rule.
        expect(await sign('apple', `${TAG}.admin`, 'Azaman Admin')).toEqual([200, null]);
        await db.user.update({ where: { email: `${TAG}.admin@t.test` }, data: { role: 'ADMIN' } });
        expect(await sign('apple', `${TAG}.admin`, 'Azaman Admin')).toEqual([200, 'Azaman Admin']);
    });

    test('display names, for members, staff and someone who already has one', async () => {
        const member = await seedUser('member');
        const save = (user, body) => as(user, 'put', '/api/users/profile', body);
        for (const [displayName, code] of [['Azaman Support', 'NAME_USES_AZAMAN'], ['\u0410zaman', 'NAME_USES_AZAMAN'], ['Customer Care', 'NAME_LOOKS_OFFICIAL'],
            ['Ama \u2705', 'NAME_HAS_BADGE_SYMBOL'], ['Ama\u200b', 'NAME_HAS_HIDDEN_CHARACTERS']]) refused(await save(member, { displayName, bio: 'x' }), code);
        expect(await db.user.findUnique({ where: { id: member.id } })).toMatchObject({ displayName: null, bio: null });
        for (const displayName of ['Fatima Zaman', 'Ama \u{1F600}', 'David Wagstaff']) {
            expect((await save(member, { displayName })).body.data.displayName).toBe(displayName);
        }
        expect((await save(member, { displayName: '' })).body.data.displayName).toBeNull();

        const admin = await seedUser('boss', { role: 'ADMIN' });
        const dev = await seedUser('dev');
        await db.azamanTeamRole.create({ data: { userId: dev.id, role: 'DEV' } });
        for (const user of [admin, dev]) expect((await save(user, { displayName: 'Azaman Support' })).status).toBe(200);

        const old = await seedUser('old', { displayName: 'Kofi Official' });
        const kept = await save(old, { displayName: 'Kofi Official', bio: 'Musician' });
        expect([kept.status, kept.body.data]).toMatchObject([200, { displayName: 'Kofi Official', bio: 'Musician' }]);
        refused(await save(old, { displayName: 'Kofi Official 2' }), 'NAME_LOOKS_OFFICIAL');
    });

    test('groups', async () => {
        const member = await seedUser('member');
        const staff = await seedUser('staff', { role: 'ADMIN' });
        const make = (user, name) => as(user, 'post', '/api/group-chats', { name });
        refused(await make(member, 'Azaman Support'), 'NAME_USES_AZAMAN');
        refused(await make(member, 'Customer Support'), 'NAME_LOOKS_OFFICIAL');
        expect(await db.groupChat.count({ where: { createdById: member.id } })).toBe(0);
        expect((await make(staff, 'Azaman Updates')).status).toBe(201);
        const made = await make(member, 'Youth Support Group');
        expect(made.status).toBe(201);
        const { id } = made.body.group;
        const rename = (body) => as(member, 'patch', `/api/group-chats/${id}`, body);
        refused(await rename({ name: 'Azaman Help' }), 'NAME_USES_AZAMAN');
        expect((await rename({ name: 'Osu Family' })).body.group.name).toBe('Osu Family');
        await db.groupChat.update({ where: { id }, data: { name: 'Admin Team' } });
        expect((await rename({ name: 'Admin Team', description: 'Us' })).body.group).toMatchObject({ name: 'Admin Team', description: 'Us' });
    });

    test('Susu groups', async () => {
        const member = await seedUser('member');
        const service = Object.create(SusuService.prototype);
        Object.assign(service, { prisma: db, _assertKycAndResidency: async () => {} });
        const make = (name) => service.createSusuStandalone({ initiatorId: member.id, name, contributionUsdc: '0', frequency: 'WEEKLY', invites: [] }).catch((e) => e);
        const no = await make('Azaman Susu');
        expect(no).toBeInstanceOf(SusuError);
        expect([no.code, no.httpStatus]).toEqual(['NAME_USES_AZAMAN', 400]);
        // An ordinary name gets as far as the next check.
        expect((await make('Makola Traders')).code).toBe('SUSU_VALIDATION_FAILED');
    });

    test('shared savings, deals and story highlights', async () => {
        const member = await seedUser('member');
        const friend = await seedUser('friend');
        const { id: friendshipId } = await db.friendship.create({ data: { requesterId: member.id, addresseeId: friend.id, status: 'ACCEPTED' } });
        const routes = [
            (name) => as(member, 'post', '/api/shared-vaults', { name, emoji: 'x', targetAmountUsdc: '10' }),
            (name) => as(member, 'post', '/api/tickets', { friendshipId, name, type: 'SERVICE_SWAP', targetAmount: 5, targetCurrency: 'GHS' }),
            (name) => as(member, 'post', '/api/stories/highlights', { title: name }),
        ];
        for (const make of routes) {
            refused(await make('Azaman Refund'), 'NAME_USES_AZAMAN');
            refused(await make('Official Support'), 'NAME_LOOKS_OFFICIAL');
        }
        expect(await db.sharedVault.count({ where: { creatorId: member.id } })).toBe(0);
        expect(await db.ticket.count({ where: { creatorId: member.id } })).toBe(0);
        for (const make of routes) expect((await make('Trip to Cape Coast')).status).toBe(201);
    });

    test('businesses, vehicle livery and loyalty programmes', async () => {
        const owner = await seedUser('owner');
        const register = (user, businessName) => as(user, 'post', '/api/business/register', { businessName, category: 'RETAIL' });
        refused(await register(owner, 'Azaman Ghana'), 'NAME_USES_AZAMAN');
        refused(await register(owner, 'Customer Care'), 'NAME_LOOKS_OFFICIAL');
        expect(await db.businessProfile.count({ where: { userId: owner.id } })).toBe(0);
        const made = await register(owner, 'Accra Tech Support');
        expect(made.status).toBe(201);
        const { id } = made.body.businessProfile;
        const patch = (body) => as(owner, 'patch', '/api/business/profile', body);
        refused(await patch({ businessName: 'Aza Man Stores', description: 'x' }), 'NAME_USES_AZAMAN');
        refused(await patch({ rideLiveryName: 'AZAMAN' }), 'NAME_USES_AZAMAN');
        expect(await db.businessProfile.findUnique({ where: { id } })).toMatchObject({ businessName: 'Accra Tech Support', description: null });
        expect((await patch({ businessName: 'Zaman Traders', rideLiveryName: 'ZAMAN' })).status).toBe(200);
        await db.businessProfile.update({ where: { id }, data: { businessName: 'Verified Autos' } });
        expect((await patch({ businessName: 'Verified Autos', description: 'Cars' })).body.businessProfile.description).toBe('Cars');

        const program = (name) => as(owner, 'post', `/api/loyalty/${id}`, { name, rewardDescription: 'Free tea' });
        refused(await program('Azaman Rewards'), 'NAME_USES_AZAMAN');
        const points = await program('Tea Points');
        expect(points.status).toBe(201);
        refused(await as(owner, 'patch', `/api/loyalty/${id}/${points.body.data.id}`, { name: 'Azaman Points' }), 'NAME_USES_AZAMAN');

        const staff = await seedUser('staff', { role: 'ADMIN' });
        expect((await register(staff, 'Azaman')).status).toBe(201);
    });

    test('when it cannot be read whether an account is staff, the name is refused', async () => {
        const { checkName, PERSON } = require('../services/names/nameGuard');
        const down = { user: { findFirst: async () => { throw new Error('database down'); } } };
        expect(await checkName(down, { name: 'Azaman', kind: PERSON, userId: 1 })).toMatchObject({ code: 'NAME_USES_AZAMAN' });
        expect(await checkName(down, { name: 'Kofi', kind: PERSON, userId: 1 })).toBeNull();
    });

    test('staff list stored names that would be refused now; nothing is changed', async () => {
        const staff = await seedUser('staff', { role: 'ADMIN', displayName: 'Azaman Admin' });
        const dev = await seedUser('dev', { displayName: 'Azaman Dev' });
        await db.azamanTeamRole.create({ data: { userId: dev.id, role: 'DEV' } });
        const fake = await seedUser('fake', { username: `azaman_help_${Date.now() % 1e6}`, displayName: 'Support' });
        const plain = await seedUser('plain', { displayName: 'Fatima Zaman' });
        const closed = await seedUser('closed', { displayName: 'Azaman', isDeleted: true });
        await db.businessProfile.create({ data: { userId: fake.id, bizId: `BIZ-${800000000 + seq}`, businessName: 'Azaman Shop', category: 'RETAIL', businessMeta: { rideLivery: { name: 'AZAMAN' } } } });
        await db.groupChat.create({ data: { name: 'Admin Team', createdById: fake.id } });

        const list = async (kind) => {
            const names = [];
            let cursor;
            do {
                const res = await as(staff, 'get', '/api/admin/team/refused-names').query({ kind, cursor });
                expect(res.status).toBe(200);
                expect(JSON.stringify(res.body)).not.toContain('@t.test');
                names.push(...res.body.names);
                cursor = res.body.nextCursor;
            } while (cursor);
            return names;
        };
        const people = await list('PEOPLE');
        expect(people.filter((n) => n.owner.id === fake.id).map((n) => [n.field, n.name, n.code])).toEqual([
            ['username', fake.username, 'NAME_USES_AZAMAN'], ['displayName', 'Support', 'NAME_LOOKS_OFFICIAL']]);
        expect(people.some((n) => [staff.id, dev.id, plain.id, closed.id].includes(n.owner.id))).toBe(false);
        const owner = { id: fake.id, azamanId: fake.azamanId, username: fake.username, displayName: 'Support' };
        expect((await list('BUSINESSES')).filter((n) => n.owner.id === fake.id)).toEqual([
            { id: expect.any(String), field: 'businessName', name: 'Azaman Shop', code: 'NAME_USES_AZAMAN', owner },
            { id: expect.any(String), field: 'rideLiveryName', name: 'AZAMAN', code: 'NAME_USES_AZAMAN', owner }]);
        expect((await list('GROUPS')).filter((n) => n.owner.id === fake.id)).toHaveLength(1);
        for (const kind of ['SHARED_SAVINGS', 'DEALS', 'HIGHLIGHTS', 'LOYALTY']) expect(Array.isArray(await list(kind))).toBe(true);

        const get = (query, user = staff) => as(user, 'get', '/api/admin/team/refused-names').query(query);
        expect((await get({ kind: 'CATS' })).body.code).toBe('INVALID_KIND');
        expect((await get({ kind: 'constructor' })).status).toBe(400);
        expect((await get({ cursor: 'abc' })).body.code).toBe('INVALID_CURSOR');
        expect((await get({}, fake)).status).toBe(403);
        expect(await db.user.findUnique({ where: { id: fake.id } })).toMatchObject({ username: fake.username, displayName: 'Support' });
    });
});
