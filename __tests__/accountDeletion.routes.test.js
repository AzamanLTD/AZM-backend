/**
 * Account deletion over HTTP: the person's request, status and cancel, the
 * re-authentication in front of the request, and the admin read and switch. The
 * real routes, controller, services and auth run; Prisma is the schema-driven
 * in-memory store. No provider is called: the notifier is a recorder, and the
 * Firebase and authenticator checks are doubles.
 */
jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../middleware/rateLimitMiddleware', () => ({ accountDeletionLimiter: (req, res, next) => next() }));
jest.mock('../src/services/totpStepClaimService', () => {
    const real = jest.requireActual('../src/services/totpStepClaimService');
    return { ...real, verifyAndClaimTotp: jest.fn() };
});
jest.mock('firebase-admin/app', () => ({ getApps: jest.fn(() => [{}]) }));
jest.mock('firebase-admin/auth', () => ({ getAuth: jest.fn() }));

const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const request = require('supertest');
const totp = require('../src/services/totpStepClaimService');
const fbApp = require('firebase-admin/app');
const fbAuth = require('firebase-admin/auth');
const { createStore, person, NOW } = require('../test-support/accountDeletionFixtures');

const ANA = 10; const KOFI = 11; const ADMIN = 1;
const HASH = bcrypt.hashSync('correct horse', 4);
const ADMIN_HASH = bcrypt.hashSync('admin pw', 4);

function users(extra = {}) {
    return [
        person(ANA, { password: HASH, isTwoFactorEnabled: false, googleId: null, ...(extra.ana || {}) }),
        person(KOFI, { password: HASH, isTwoFactorEnabled: false, googleId: null, username: 'kofi', email: 'kofi@example.com' }),
        { ...person(ADMIN, { password: ADMIN_HASH, isTwoFactorEnabled: false, googleId: null, role: 'ADMIN', username: 'root', email: 'root@example.com' }) },
    ];
}

function build({ setting = { id: 1, enabled: true, dryRun: true, graceDays: 30, updatedById: null, updatedAt: NOW }, seed = {}, ana } = {}) {
    const prisma = createStore({
        user: users({ ana }),
        adminRoleAssignment: [],
        ...(setting ? { accountDeletionSetting: [setting] } : {}),
        ...seed,
    });
    const notifier = { requested: jest.fn(async () => {}), cancelled: jest.fn(async () => {}), erased: jest.fn(async () => {}), blocked: jest.fn(async () => {}) };
    const a = express();
    a.set('prisma', prisma);
    a.set('accountDeletionNotifier', notifier);
    a.use(express.json());
    const routes = require('../routes/accountDeletionRoutes');
    a.use('/api/users/me', routes);
    a.use('/api/account-deletions', routes.adminRouter);
    return { a, prisma, notifier };
}

const token = (id, role = 'USER') => `Bearer ${jwt.sign({ id, role, tokenVersion: 3 }, process.env.JWT_SECRET)}`;
const adminToken = () => `Bearer ${jwt.sign({ id: ADMIN, role: 'ADMIN', tokenVersion: 3 }, process.env.JWT_SECRET)}`;
const as = (a, id) => ({
    get: (u) => request(a).get(u).set('Authorization', token(id)),
    post: (u, b = {}) => request(a).post(u).set('Authorization', token(id)).send(b),
});
const admin = (a) => ({
    get: (u) => request(a).get(u).set('Authorization', adminToken()),
    put: (u, b = {}) => request(a).put(u).set('Authorization', adminToken()).send(b),
});
const ask = (a, body = { password: 'correct horse' }, id = ANA) => as(a, id).post('/api/users/me/deletion-request', body);

beforeEach(() => {
    jest.clearAllMocks();
    totp.verifyAndClaimTotp.mockResolvedValue({ ok: true });
    fbApp.getApps.mockReturnValue([{}]);
});

describe('the switch is off', () => {
    test('with no setting row, a request is refused with 503 before any password or code is asked', async () => {
        const { a, prisma } = build({ setting: null });
        const res = await ask(a, {});
        expect(res.status).toBe(503);
        expect(res.body).toMatchObject({ success: false, code: 'DELETION_NOT_ENABLED' });
        expect(prisma.tables.accountDeletionRequest).toHaveLength(0);
        expect(totp.verifyAndClaimTotp).not.toHaveBeenCalled();
    });

    test('with the row saved as off, the same', async () => {
        const { a } = build({ setting: { id: 1, enabled: false, dryRun: true, graceDays: 30, updatedById: null, updatedAt: NOW } });
        expect((await ask(a)).status).toBe(503);
    });

    test('status still answers, saying it is off', async () => {
        const { a } = build({ setting: null });
        const res = await as(a, ANA).get('/api/users/me/deletion-request');
        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({ success: true, enabled: false, graceDays: 30, request: null });
    });
});

describe('POST /api/users/me/deletion-request', () => {
    test('needs a signed-in person', async () => {
        const { a } = build();
        expect((await request(a).post('/api/users/me/deletion-request').send({ password: 'correct horse' })).status).toBe(401);
    });

    test('with the right password it stores one request, 30 days ahead, and answers 201', async () => {
        const { a, prisma, notifier } = build();
        const res = await ask(a, { password: 'correct horse', reasonCode: 'privacy' });
        expect(res.status).toBe(201);
        expect(res.body.success).toBe(true);
        expect(res.body.graceDays).toBe(30);
        expect(res.body.request).toMatchObject({ status: 'PENDING', canCancel: true });
        expect(res.body.request).not.toHaveProperty('erasureRef');
        const row = prisma.tables.accountDeletionRequest[0];
        expect(row).toMatchObject({ userId: ANA, status: 'PENDING', activeKey: String(ANA), reasonCode: 'PRIVACY' });
        expect(row.erasureRef).toMatch(/^ER-[0-9a-f]{24}$/);
        const days = (row.scheduledFor - row.requestedAt) / 86400000;
        expect(days).toBeCloseTo(30, 5);
        expect(notifier.requested).toHaveBeenCalledWith(expect.objectContaining({ userId: ANA, email: 'ama10@example.com' }));
        // the account is untouched until the erasure
        expect(prisma.tables.user.find((u) => u.id === ANA)).toMatchObject({ isDeleted: false, username: 'ama10' });
        expect(prisma.tables.auditLog[0]).toMatchObject({ action: 'ACCOUNT_DELETION_REQUESTED', actorId: ANA, targetId: String(ANA) });
    });

    test('the grace period is the admin setting', async () => {
        const { a, prisma } = build({ setting: { id: 1, enabled: true, dryRun: true, graceDays: 14, updatedById: null, updatedAt: NOW } });
        await ask(a);
        const row = prisma.tables.accountDeletionRequest[0];
        expect((row.scheduledFor - row.requestedAt) / 86400000).toBeCloseTo(14, 5);
    });

    test('a wrong password, or none, is refused and stores nothing', async () => {
        const { a, prisma } = build();
        const wrong = await ask(a, { password: 'nope' });
        expect(wrong.status).toBe(401);
        expect(wrong.body.code).toBe('PASSWORD_INVALID');
        const none = await ask(a, {});
        expect(none.status).toBe(401);
        expect(none.body.code).toBe('PASSWORD_REQUIRED');
        expect(prisma.tables.accountDeletionRequest).toHaveLength(0);
    });

    test('a bad reason code is refused with the allowed list', async () => {
        const { a } = build();
        const res = await ask(a, { password: 'correct horse', reasonCode: 'because I said so' });
        expect(res.status).toBe(400);
        expect(res.body).toMatchObject({ code: 'INVALID_REASON', allowed: expect.arrayContaining(['PRIVACY']) });
    });

    test('with two-factor on, the authenticator code is needed as well as the password, and the password is checked first', async () => {
        const { a, prisma } = build({ ana: { isTwoFactorEnabled: true } });
        const noCode = await ask(a, { password: 'correct horse' });
        expect(noCode.status).toBe(401);
        expect(noCode.body.code).toBe('2FA_REQUIRED');

        totp.verifyAndClaimTotp.mockResolvedValueOnce({ ok: false, code: 'TOTP_INVALID' });
        const badCode = await ask(a, { password: 'correct horse', totpToken: '000000' });
        expect(badCode.status).toBe(401);

        const wrongPassword = await ask(a, { password: 'nope', totpToken: '123456' });
        expect(wrongPassword.status).toBe(401);
        expect(totp.verifyAndClaimTotp).toHaveBeenCalledTimes(1); // a wrong password never spends a code

        const ok = await ask(a, { password: 'correct horse', totpToken: '123456' });
        expect(ok.status).toBe(201);
        expect(prisma.tables.accountDeletionRequest).toHaveLength(1);
    });

    test('a replayed authenticator code is a 409 and stores nothing', async () => {
        const { a, prisma } = build({ ana: { isTwoFactorEnabled: true } });
        totp.verifyAndClaimTotp.mockResolvedValueOnce({ ok: false, code: totp.TOTP_CODES.REPLAYED });
        const res = await ask(a, { password: 'correct horse', totpToken: '123456' });
        expect(res.status).toBe(409);
        expect(prisma.tables.accountDeletionRequest).toHaveLength(0);
    });

    test('a person who signed in with Google has no password: a fresh provider sign-in is required instead', async () => {
        const { a, prisma } = build({ ana: { password: '', googleId: 'g-uid-1' } });
        const none = await ask(a, {});
        expect(none.status).toBe(401);
        expect(none.body.code).toBe('REAUTH_REQUIRED');

        const verify = jest.fn();
        fbAuth.getAuth.mockReturnValue({ verifyIdToken: verify });
        const nowSeconds = Math.floor(Date.now() / 1000);

        verify.mockResolvedValueOnce({ uid: 'someone-else', auth_time: nowSeconds });
        expect((await ask(a, { ssoProvider: 'google', ssoIdToken: 't' })).body.code).toBe('REAUTH_FAILED');

        verify.mockResolvedValueOnce({ uid: 'g-uid-1', auth_time: nowSeconds - 3600 });
        expect((await ask(a, { ssoProvider: 'google', ssoIdToken: 't' })).body.code).toBe('REAUTH_STALE');

        verify.mockRejectedValueOnce(new Error('expired'));
        expect((await ask(a, { ssoProvider: 'google', ssoIdToken: 't' })).body.code).toBe('REAUTH_FAILED');

        // a token for the provider that is not linked to this account
        expect((await ask(a, { ssoProvider: 'apple', ssoIdToken: 't' })).body.code).toBe('REAUTH_FAILED');
        expect(prisma.tables.accountDeletionRequest).toHaveLength(0);

        verify.mockResolvedValueOnce({ uid: 'g-uid-1', auth_time: nowSeconds - 30 });
        const ok = await ask(a, { ssoProvider: 'google', ssoIdToken: 't' });
        expect(ok.status).toBe(201);
        expect(prisma.tables.accountDeletionRequest).toHaveLength(1);
    });

    test('when Firebase Admin is not running, a provider sign-in cannot be confirmed: 503, never a pass', async () => {
        const { a, prisma } = build({ ana: { password: '', googleId: 'g-uid-1' } });
        fbApp.getApps.mockReturnValue([]);
        const res = await ask(a, { ssoProvider: 'google', ssoIdToken: 't' });
        expect(res.status).toBe(503);
        expect(prisma.tables.accountDeletionRequest).toHaveLength(0);
    });

    test('a second request while one is open is a 409 that returns the open one', async () => {
        const { a, prisma } = build();
        await ask(a);
        const again = await ask(a);
        expect(again.status).toBe(409);
        expect(again.body).toMatchObject({ code: 'ALREADY_REQUESTED', request: { status: 'PENDING' } });
        expect(prisma.tables.accountDeletionRequest).toHaveLength(1);
    });

    test('two requests at the same moment end as one: the unique key refuses the second', async () => {
        const { a, prisma } = build();
        const [x, y] = await Promise.all([ask(a), ask(a)]);
        expect([x.status, y.status].sort()).toEqual([201, 409]);
        expect(prisma.tables.accountDeletionRequest).toHaveLength(1);
    });

    test('a person with money in the wallet is refused with the blockers as a machine-readable list, and nothing is stored', async () => {
        const { a, prisma, notifier } = build({
            ana: { availableBalance: '12.50000000', nativeGhsBalance: '3.00' },
            seed: {
                withdrawal: [{ id: 1, userId: ANA, status: 'PENDING' }],
                businessOrder: [{ id: 'o1', customerId: ANA, businessProfileId: 'b', status: 'PAID' }],
                reservation: [{ id: 'r1', customerId: ANA, businessProfileId: 'b', status: 'CONFIRMED' }],
                susuCycle: [{ id: 'c1', payoutUserId: ANA, status: 'PENDING' }],
                smartEscrow: [{ id: 'e1', payerId: ANA, payeeId: KOFI, status: 'FUNDED' }],
            },
        });
        const res = await ask(a);
        expect(res.status).toBe(409);
        expect(res.body.success).toBe(false);
        expect(res.body.code).toBe('DELETION_BLOCKED');
        const byCode = Object.fromEntries(res.body.blockers.map((b) => [b.code, b]));
        expect(Object.keys(byCode).sort()).toEqual(['ACTIVE_BOOKINGS', 'ESCROW_HELD', 'OPEN_ORDERS', 'PENDING_WITHDRAWALS', 'UNSETTLED_PAYOUTS', 'WALLET_BALANCE']);
        expect(byCode.WALLET_BALANCE.detail).toEqual({ usdcAvailable: '12.50000000', cedis: '3.00' });
        expect(byCode.OPEN_ORDERS).toMatchObject({ count: 1, message: expect.any(String) });
        expect(prisma.tables.accountDeletionRequest).toHaveLength(0);
        expect(notifier.requested).not.toHaveBeenCalled();
    });

    test('a database without the tables answers 503, not a guess', async () => {
        const { a, prisma } = build();
        prisma.accountDeletionRequest.findFirst = async () => { throw Object.assign(new Error('table missing'), { code: 'P2021' }); };
        const res = await ask(a);
        expect(res.status).toBe(503);
        expect(res.body.code).toBe('NOT_INSTALLED');
    });

    test('the password never reaches a response or the audit log', async () => {
        const { a, prisma } = build();
        const res = await ask(a);
        expect(JSON.stringify(res.body)).not.toMatch(/correct horse/);
        expect(JSON.stringify(prisma.tables.auditLog)).not.toMatch(/correct horse/);
        expect(JSON.stringify(prisma.tables.accountDeletionRequest)).not.toMatch(/correct horse/);
    });
});

describe('GET /api/users/me/deletion-request', () => {
    test('shows the open request, and with ?blockers=1 the live list', async () => {
        const { a, prisma } = build();
        await ask(a);
        const res = await as(a, ANA).get('/api/users/me/deletion-request');
        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({ success: true, enabled: true, graceDays: 30, request: { status: 'PENDING', canCancel: true } });
        expect(res.body).not.toHaveProperty('blockers');
        expect(res.headers['cache-control']).toBe('no-store');

        prisma.tables.user.find((u) => u.id === ANA).availableBalance = '1';
        const live = await as(a, ANA).get('/api/users/me/deletion-request?blockers=1');
        expect(live.body.blockers.map((b) => b.code)).toEqual(['WALLET_BALANCE']);
    });

    test('a person sees only their own request', async () => {
        const { a } = build();
        await ask(a);
        const other = await as(a, KOFI).get('/api/users/me/deletion-request');
        expect(other.body.request).toBeNull();
    });
});

describe('POST /api/users/me/deletion-request/cancel', () => {
    test('cancels during the grace period and frees the person to ask again', async () => {
        const { a, prisma, notifier } = build();
        await ask(a);
        const res = await as(a, ANA).post('/api/users/me/deletion-request/cancel');
        expect(res.status).toBe(200);
        expect(res.body.request).toMatchObject({ status: 'CANCELLED', canCancel: false });
        expect(prisma.tables.accountDeletionRequest[0]).toMatchObject({ status: 'CANCELLED', activeKey: null });
        expect(notifier.cancelled).toHaveBeenCalled();
        expect(prisma.tables.auditLog.map((r) => r.action)).toEqual(['ACCOUNT_DELETION_REQUESTED', 'ACCOUNT_DELETION_CANCELLED']);
        expect((await ask(a)).status).toBe(201);
        expect(prisma.tables.accountDeletionRequest).toHaveLength(2);
    });

    test('cancelling needs no password: a person must always be able to stop it', async () => {
        const { a } = build();
        await ask(a);
        expect((await as(a, ANA).post('/api/users/me/deletion-request/cancel', {})).status).toBe(200);
    });

    test('still works when the switch has since been turned off', async () => {
        const { a, prisma } = build();
        await ask(a);
        prisma.tables.accountDeletionSetting[0].enabled = false;
        expect((await as(a, ANA).post('/api/users/me/deletion-request/cancel')).status).toBe(200);
    });

    test('nothing to cancel is a 404; a request the worker has claimed is a 409; nobody can cancel another person\'s', async () => {
        const { a, prisma } = build();
        expect((await as(a, ANA).post('/api/users/me/deletion-request/cancel')).status).toBe(404);
        await ask(a);
        expect((await as(a, KOFI).post('/api/users/me/deletion-request/cancel')).status).toBe(404);
        prisma.tables.accountDeletionRequest[0].status = 'PROCESSING';
        const res = await as(a, ANA).post('/api/users/me/deletion-request/cancel');
        expect(res.status).toBe(409);
        expect(res.body.code).toBe('ALREADY_PROCESSING');
        expect(prisma.tables.accountDeletionRequest[0].status).toBe('PROCESSING');
    });
});

describe('admin', () => {
    test('an ordinary user and a visitor are refused every admin route', async () => {
        const { a } = build();
        for (const [method, url] of [['get', '/api/account-deletions/admin/requests'], ['get', '/api/account-deletions/admin/requests/x'], ['get', '/api/account-deletions/admin/settings'], ['put', '/api/account-deletions/admin/settings']]) {
            expect((await request(a)[method](url).send({})).status).toBe(401);
            expect((await request(a)[method](url).set('Authorization', token(ANA)).send({})).status).toBe(403);
        }
    });

    test('lists and shows requests, with the live blockers and the last dry-run report, and no personal data', async () => {
        const { a, prisma } = build();
        await ask(a);
        prisma.tables.accountDeletionRequest[0].dryRunReport = { at: NOW.toISOString(), wouldErase: true, blockers: [], statements: { refreshToken: 2 } };
        const list = await admin(a).get('/api/account-deletions/admin/requests?status=pending');
        expect(list.status).toBe(200);
        expect(list.body.requests).toHaveLength(1);
        const one = await admin(a).get(`/api/account-deletions/admin/requests/${list.body.requests[0].id}`);
        expect(one.status).toBe(200);
        expect(one.body.request.dryRunReport.statements.refreshToken).toBe(2);
        expect(one.body.liveBlockers).toEqual([]);
        expect(JSON.stringify(one.body)).not.toMatch(/ama10@example|correct horse|Ama K|0200000000/);
        expect((await admin(a).get('/api/account-deletions/admin/requests/nope')).status).toBe(404);
        expect((await admin(a).get('/api/account-deletions/admin/requests?status=weird')).status).toBe(400);
    });

    test('the switch: read, save with the admin\'s own password, audit it', async () => {
        const { a, prisma } = build({ setting: null });
        const before = await admin(a).get('/api/account-deletions/admin/settings');
        expect(before.body.setting).toEqual({ enabled: false, dryRun: true, graceDays: 30, configured: false });

        expect((await admin(a).put('/api/account-deletions/admin/settings', { enabled: true })).status).toBe(401); // no password
        expect(prisma.tables.accountDeletionSetting).toHaveLength(0);

        const on = await admin(a).put('/api/account-deletions/admin/settings', { enabled: true, graceDays: 21, password: 'admin pw' });
        expect(on.status).toBe(200);
        expect(on.body.setting).toEqual({ enabled: true, dryRun: true, graceDays: 21, configured: true });
        expect(prisma.tables.accountDeletionSetting[0]).toMatchObject({ enabled: true, dryRun: true, graceDays: 21, updatedById: ADMIN });
        expect(prisma.tables.auditLog.at(-1)).toMatchObject({ action: 'ACCOUNT_DELETION_SETTING_UPDATE', actorId: ADMIN, targetId: 'account-deletion' });
        expect(JSON.stringify(prisma.tables.auditLog)).not.toMatch(/admin pw/);
    });

    test('turning the dry run off needs the word ERASE typed out; values are validated', async () => {
        const { a, prisma } = build();
        const put = (body) => admin(a).put('/api/account-deletions/admin/settings', { password: 'admin pw', ...body });
        const refused = await put({ dryRun: false });
        expect(refused.status).toBe(400);
        expect(refused.body.code).toBe('CONFIRMATION_REQUIRED');
        expect(prisma.tables.accountDeletionSetting[0].dryRun).toBe(true);
        expect((await put({ dryRun: false, confirmErase: 'erase' })).status).toBe(400);
        expect((await put({ dryRun: false, confirmErase: 'ERASE' })).status).toBe(200);
        expect(prisma.tables.accountDeletionSetting[0].dryRun).toBe(false);
        for (const bad of [{ enabled: 'yes' }, { graceDays: 3 }, { graceDays: 400 }, { graceDays: 30.5 }, {}]) {
            expect((await put(bad)).status).toBe(400);
        }
    });

    test('the audit row for the setting carries the change and the previous value, never the confirmation or password', async () => {
        const { a, prisma } = build();
        await admin(a).put('/api/account-deletions/admin/settings', { password: 'admin pw', dryRun: false, confirmErase: 'ERASE' });
        const row = prisma.tables.auditLog.at(-1);
        expect(row.metadata).toEqual({ changed: { dryRun: false }, previous: { enabled: true, dryRun: true, graceDays: 30 } });
    });
});
