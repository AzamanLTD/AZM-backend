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

const ANA = 10; const KOFI = 11; const ADMIN = 1; const ADMIN2 = 2;
const HASH = bcrypt.hashSync('correct horse', 4);
const ADMIN_HASH = bcrypt.hashSync('admin pw', 4);
const ADMIN2_HASH = bcrypt.hashSync('admin2 pw', 4);

function users(extra = {}) {
    return [
        // azmBalance 0: points are tested on their own; they need a separate agreement
        person(ANA, { password: HASH, isTwoFactorEnabled: false, googleId: null, azmBalance: 0, ...(extra.ana || {}) }),
        person(KOFI, { password: HASH, isTwoFactorEnabled: false, googleId: null, username: 'kofi', email: 'kofi@example.com' }),
        { ...person(ADMIN2, { password: ADMIN2_HASH, isTwoFactorEnabled: false, googleId: null, role: 'ADMIN', username: 'root2', email: 'root2@example.com', phoneNumber: '+233200000002', azmBalance: 0 }) },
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
const adminToken2 = () => `Bearer ${jwt.sign({ id: ADMIN2, role: 'ADMIN', tokenVersion: 3 }, process.env.JWT_SECRET)}`;
const admin2 = (a) => ({ put: (u, b = {}) => request(a).put(u).set('Authorization', adminToken2()).send(b) });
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

        verify.mockResolvedValueOnce({ uid: 'someone-else', firebase: { sign_in_provider: 'google.com' }, auth_time: nowSeconds });
        expect((await ask(a, { ssoProvider: 'google', ssoIdToken: 't' })).body.code).toBe('REAUTH_FAILED');

        verify.mockResolvedValueOnce({ uid: 'g-uid-1', firebase: { sign_in_provider: 'google.com' }, auth_time: nowSeconds - 3600 });
        expect((await ask(a, { ssoProvider: 'google', ssoIdToken: 't' })).body.code).toBe('REAUTH_STALE');

        verify.mockResolvedValueOnce({ uid: 'g-uid-1', firebase: { sign_in_provider: 'apple.com' }, auth_time: nowSeconds });
        expect((await ask(a, { ssoProvider: 'google', ssoIdToken: 't' })).body.code).toBe('REAUTH_FAILED');
        expect(verify).toHaveBeenCalledWith('t', true);

        verify.mockRejectedValueOnce(new Error('expired'));
        expect((await ask(a, { ssoProvider: 'google', ssoIdToken: 't' })).body.code).toBe('REAUTH_FAILED');

        // a token for the provider that is not linked to this account
        expect((await ask(a, { ssoProvider: 'apple', ssoIdToken: 't' })).body.code).toBe('REAUTH_FAILED');
        expect(prisma.tables.accountDeletionRequest).toHaveLength(0);

        verify.mockResolvedValueOnce({ uid: 'g-uid-1', firebase: { sign_in_provider: 'google.com' }, auth_time: nowSeconds - 30 });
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
        expect(before.body.setting).toMatchObject({ enabled: false, dryRun: true, graceDays: 30, configured: false, erasureArmedById: null });

        expect((await admin(a).put('/api/account-deletions/admin/settings', { enabled: true })).status).toBe(401); // no password
        expect(prisma.tables.accountDeletionSetting).toHaveLength(0);

        const on = await admin(a).put('/api/account-deletions/admin/settings', { enabled: true, graceDays: 21, password: 'admin pw' });
        expect(on.status).toBe(200);
        expect(on.body.setting).toMatchObject({ enabled: true, dryRun: true, graceDays: 21, configured: true });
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
        for (const bad of [{ enabled: 'yes' }, { graceDays: 3 }, { graceDays: 400 }, { graceDays: 30.5 }, {}]) {
            expect((await put(bad)).status).toBe(400);
        }
    });

    describe('real erasure needs two different admins', () => {
        const erase = { dryRun: false, confirmErase: 'ERASE' };
        const first = (a) => admin(a).put('/api/account-deletions/admin/settings', { password: 'admin pw', ...erase });
        const second = (a, body = erase) => admin2(a).put('/api/account-deletions/admin/settings', { password: 'admin2 pw', ...body });

        test('the first admin only arms it: 202, the dry run stays on, and it is audited as an arm', async () => {
            const { a, prisma } = build();
            const res = await first(a);
            expect(res.status).toBe(202);
            expect(res.body).toMatchObject({ success: true, armed: true, needsSecondAdmin: true });
            expect(prisma.tables.accountDeletionSetting[0]).toMatchObject({ dryRun: true, armedById: ADMIN });
            expect(prisma.tables.auditLog.at(-1)).toMatchObject({ action: 'ACCOUNT_DELETION_ERASURE_ARMED', actorId: ADMIN });
        });

        test('the same admin again does not complete it', async () => {
            const { a, prisma } = build();
            await first(a);
            expect((await first(a)).status).toBe(202);
            expect(prisma.tables.accountDeletionSetting[0].dryRun).toBe(true);
        });

        test('a different admin within 24 hours completes it, and the arm is spent', async () => {
            const { a, prisma } = build();
            await first(a);
            const res = await second(a);
            expect(res.status).toBe(200);
            expect(res.body).toMatchObject({ armed: false, setting: { dryRun: false } });
            expect(prisma.tables.accountDeletionSetting[0]).toMatchObject({ dryRun: false, armedById: null, armedAt: null, updatedById: ADMIN2 });
            expect(prisma.tables.auditLog.at(-1)).toMatchObject({ action: 'ACCOUNT_DELETION_SETTING_UPDATE', actorId: ADMIN2 });
        });

        test('the second admin must send the SAME request: a different one only re-arms', async () => {
            const { a, prisma } = build();
            await first(a);
            const res = await second(a, { ...erase, graceDays: 10 });
            expect(res.status).toBe(202);
            expect(prisma.tables.accountDeletionSetting[0]).toMatchObject({ dryRun: true, armedById: ADMIN2 });
        });

        test('one person behind two admin accounts is not two people', async () => {
            const { a, prisma } = build();
            prisma.tables.user.find((u) => u.id === ADMIN2).email = prisma.tables.user.find((u) => u.id === ADMIN).email;
            await first(a);
            const res = await second(a);
            expect(res.status).toBe(403);
            expect(res.body.code).toBe('SECOND_ADMIN_REQUIRED');
            expect(prisma.tables.accountDeletionSetting[0]).toMatchObject({ dryRun: true, armedById: ADMIN });
        });

        test('a spent arm cannot be used again: a second admin call after completion does not re-arm or re-apply', async () => {
            const { a, prisma } = build();
            await first(a);
            expect((await second(a)).status).toBe(200);
            // it is on now: sending the same request again changes nothing and arms nothing
            const again = await second(a);
            expect(again.status).toBe(200);
            expect(prisma.tables.accountDeletionSetting[0]).toMatchObject({ dryRun: false, armedById: null });
        });

        test('two second calls that both read the arm before either wrote: only one spends it', async () => {
            // The in-memory store runs calls one after the other, so the race is made by hand: both calls
            // are given the same stale read of the armed row, as two simultaneous requests would see it.
            const { a, prisma } = build();
            await first(a);
            const armed = { ...prisma.tables.accountDeletionSetting[0] };
            const realFind = prisma.accountDeletionSetting.findUnique;
            let stale = true;
            prisma.accountDeletionSetting.findUnique = async (q) => (stale ? { ...armed } : realFind(q));
            const { updateSetting } = require('../services/accountDeletion/setting');
            const run = () => updateSetting(prisma, { adminId: ADMIN2, adminName: 'root2', body: erase, ipAddress: '10.0.0.2' });
            const results = await Promise.allSettled([run(), run()]);
            stale = false;
            expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
            const lost = results.find((r) => r.status === 'rejected');
            expect(lost.reason).toMatchObject({ code: 'ARM_ALREADY_USED', status: 409 });
            expect(prisma.tables.accountDeletionSetting[0]).toMatchObject({ dryRun: false, armedById: null });
            expect(prisma.tables.auditLog.filter((r) => r.action === 'ACCOUNT_DELETION_SETTING_UPDATE' && r.metadata && r.metadata.armedBy === ADMIN)).toHaveLength(1);
        });

        test('an arm older than 24 hours is stale: the second admin only re-arms', async () => {
            const { a, prisma } = build();
            await first(a);
            prisma.tables.accountDeletionSetting[0].armedAt = new Date(Date.now() - 25 * 3600 * 1000);
            const res = await second(a);
            expect(res.status).toBe(202);
            expect(prisma.tables.accountDeletionSetting[0]).toMatchObject({ dryRun: true, armedById: ADMIN2 });
        });

        test('putting the dry run back on, or saving anything else, clears an arm', async () => {
            const { a, prisma } = build();
            await first(a);
            await admin(a).put('/api/account-deletions/admin/settings', { password: 'admin pw', graceDays: 14 });
            expect(prisma.tables.accountDeletionSetting[0]).toMatchObject({ armedById: null, graceDays: 14 });
            expect((await second(a)).status).toBe(202); // nothing was armed any more
        });

        test('turning it on needs no second admin once it is on: switching back to a dry run is immediate', async () => {
            const { a, prisma } = build();
            await first(a); await second(a);
            const back = await admin(a).put('/api/account-deletions/admin/settings', { password: 'admin pw', dryRun: true });
            expect(back.status).toBe(200);
            expect(prisma.tables.accountDeletionSetting[0].dryRun).toBe(true);
        });
    });

    test('the audit row for the setting carries the change and the previous value, never the confirmation or password', async () => {
        const { a, prisma } = build();
        await admin(a).put('/api/account-deletions/admin/settings', { password: 'admin pw', dryRun: false, confirmErase: 'ERASE' });
        const row = prisma.tables.auditLog.at(-1);
        // the first admin only armed it: the audit row says what it was armed for, and that nothing changed
        expect(row.action).toBe('ACCOUNT_DELETION_ERASURE_ARMED');
        expect(row.metadata).toEqual({ changed: {}, armedFor: { dryRun: false }, previous: { enabled: true, dryRun: true, graceDays: 30 } });
        expect(JSON.stringify(row)).not.toMatch(/ERASE"|admin pw/);
    });

    test('money held for an erased account is listed for an admin, and only for an admin', async () => {
        const { a, prisma } = build({ seed: { unresolvedInboundFund: [{ id: 'f1', userId: ANA, source: 'TATUM_CRYPTO', providerRef: '0xabc', amount: '5', currency: 'USDC', status: 'OPEN', note: null, resolvedAt: null, resolvedById: null, createdAt: NOW, updatedAt: NOW }] } });
        const res = await admin(a).get('/api/account-deletions/admin/inbound-funds?status=open');
        expect(res.status).toBe(200);
        expect(res.body.funds).toEqual([expect.objectContaining({ id: 'f1', source: 'TATUM_CRYPTO' })]);
        expect((await request(a).get('/api/account-deletions/admin/inbound-funds').set('Authorization', token(ANA))).status).toBe(403);
        void prisma;
    });
});

describe('settling a held amount over HTTP', () => {
    const fund = { id: 'f1', userId: ANA, source: 'TATUM_CRYPTO', providerRef: '0xabc', outputRef: '', amount: '5', currency: 'USDC', status: 'OPEN', note: null, resolvedAt: null, resolvedById: null, resolutionNote: null, refundReference: null, createdAt: NOW, updatedAt: NOW };
    const post = (a, id, body, tok = adminToken()) => request(a).post(`/api/account-deletions/admin/inbound-funds/${id}/resolve`).set('Authorization', tok).send(body);

    test('an admin with the admin password records a refund once; a second try is 409 and a repeat is the same record', async () => {
        const { a, prisma } = build({ seed: { unresolvedInboundFund: [{ ...fund }] } });
        const ok = await post(a, 'f1', { password: 'admin pw', resolution: 'REFUNDED', refundReference: 'MOOLRE-1' });
        expect(ok.status).toBe(200);
        expect(ok.body).toMatchObject({ success: true, replayed: false, fund: { status: 'REFUNDED', refundReference: 'MOOLRE-1', resolvedById: ADMIN } });
        expect(prisma.tables.auditLog.at(-1)).toMatchObject({ action: 'ACCOUNT_DELETION_FUND_RESOLVED', actorId: ADMIN });
        const again = await post(a, 'f1', { password: 'admin pw', resolution: 'REFUNDED', refundReference: 'MOOLRE-1' });
        expect(again.status).toBe(200);
        expect(again.body.replayed).toBe(true);
        const other = await post(a, 'f1', { password: 'admin pw', resolution: 'REFUNDED', refundReference: 'MOOLRE-2' });
        expect(other.status).toBe(409);
        expect(other.body.code).toBe('ALREADY_RESOLVED');
        expect(prisma.tables.unresolvedInboundFund[0].refundReference).toBe('MOOLRE-1');
    });

    test('it needs the admin password or code, the platform.settings right, and a known hold', async () => {
        const { a, prisma } = build({ seed: { unresolvedInboundFund: [{ ...fund }] } });
        expect((await post(a, 'f1', { resolution: 'REFUNDED', refundReference: 'X' })).status).toBeGreaterThanOrEqual(400);
        expect((await post(a, 'f1', { password: 'admin pw', resolution: 'REFUNDED', refundReference: 'X' }, token(ANA))).status).toBe(403);
        expect((await post(a, 'nope', { password: 'admin pw', resolution: 'DISMISSED', note: 'x' })).status).toBe(404);
        expect(prisma.tables.unresolvedInboundFund[0].status).toBe('OPEN');
    });
});

describe('agreeing again to lose points earned after the first agreement', () => {
    test('stores the new amounts; a person with no open request gets 404; the body must say acknowledgeForfeit: true', async () => {
        const req = { id: 'r1', userId: ANA, activeKey: String(ANA), erasureRef: 'ER-aaaaaaaaaaaaaaaaaaaaaaaa', status: 'PENDING', reasonCode: null, requestedAt: NOW, scheduledFor: NOW, forfeitAcknowledgedAt: NOW, forfeitSnapshot: { azmPoints: '1' }, createdAt: NOW, updatedAt: NOW };
        const { a, prisma } = build({ ana: { azmBalance: '9' }, seed: { accountDeletionRequest: [req] } });
        expect((await as(a, ANA).post('/api/users/me/deletion-request/acknowledge-forfeit', { acknowledgeForfeit: false })).status).toBe(400);
        const ok = await as(a, ANA).post('/api/users/me/deletion-request/acknowledge-forfeit', { acknowledgeForfeit: true });
        expect(ok.status).toBe(200);
        expect(ok.body.forfeits).toEqual({ azmPoints: '9' });
        expect(prisma.tables.accountDeletionRequest[0].forfeitSnapshot).toEqual({ azmPoints: '9' });
        const none = build({});
        expect((await as(none.a, ANA).post('/api/users/me/deletion-request/acknowledge-forfeit', { acknowledgeForfeit: true })).status).toBe(404);
    });
});

describe('points and discount credit: not a blocker, but the person must agree to lose them', () => {
    test('without the agreement the request is refused with the amounts, and nothing is stored', async () => {
        const { a, prisma } = build({ ana: { azmBalance: '120.5', activeDiscountCredit: '3' } });
        const res = await ask(a);
        expect(res.status).toBe(409);
        expect(res.body).toMatchObject({ success: false, code: 'FORFEIT_ACK_REQUIRED', forfeits: { azmPoints: '120.5', discountCredit: '3' } });
        expect(prisma.tables.accountDeletionRequest).toHaveLength(0);
        const status = await as(a, ANA).get('/api/users/me/deletion-request?blockers=1');
        expect(status.body.forfeits).toEqual({ azmPoints: '120.5', discountCredit: '3' });
        expect(status.body.blockers).toEqual([]); // not a blocker
    });

    test('with acknowledgeForfeit: true the request is stored with the agreement and the amounts, and the audit row has them', async () => {
        const { a, prisma } = build({ ana: { azmBalance: '120.5' } });
        const res = await ask(a, { password: 'correct horse', acknowledgeForfeit: true });
        expect(res.status).toBe(201);
        expect(res.body.forfeited).toEqual({ azmPoints: '120.5' });
        expect(prisma.tables.accountDeletionRequest[0]).toMatchObject({ forfeitSnapshot: { azmPoints: '120.5' } });
        expect(prisma.tables.accountDeletionRequest[0].forfeitAcknowledgedAt).toBeInstanceOf(Date);
        expect(prisma.tables.auditLog[0].metadata).toMatchObject({ forfeitAcknowledged: true, forfeits: { azmPoints: '120.5' } });
    });

    test('anything but a real true is not an agreement', async () => {
        const { a } = build({ ana: { azmBalance: '1' } });
        for (const v of ['true', 1, 'yes']) expect((await ask(a, { password: 'correct horse', acknowledgeForfeit: v })).status).toBe(409);
    });

    test('a person with none needs no agreement, and the answer says nothing was forfeited', async () => {
        const { a } = build();
        const res = await ask(a);
        expect(res.status).toBe(201);
        expect(res.body.forfeited).toBeNull();
    });
});

describe('what the person is told while the dry run is on', () => {
    test('the request is recorded, no date is promised, and the status says erasure is not active', async () => {
        const { a, notifier } = build(); // dry run on
        const res = await ask(a);
        expect(res.status).toBe(201);
        expect(res.body.erasureActive).toBe(false);
        expect(res.body.message).not.toMatch(/\d{4}-\d{2}-\d{2}/);
        expect(res.body.message).toMatch(/not switched on yet/);
        expect(notifier.requested).toHaveBeenCalledWith(expect.objectContaining({ scheduledFor: null }));
        expect((await as(a, ANA).get('/api/users/me/deletion-request')).body.erasureActive).toBe(false);
    });

    test('with it off the date is promised', async () => {
        const { a, notifier } = build({ setting: { id: 1, enabled: true, dryRun: false, graceDays: 30, armedById: null, armedAt: null, updatedById: null, updatedAt: NOW } });
        const res = await ask(a);
        expect(res.body.erasureActive).toBe(true);
        expect(res.body.message).toMatch(/will be deleted on \d{4}-\d{2}-\d{2}/);
        expect(notifier.requested.mock.calls[0][0].scheduledFor).toBeInstanceOf(Date);
    });
});

describe('the audit trail names the person only by id', () => {
    test('no username and no network address are written when a request is made or cancelled', async () => {
        const { a, prisma } = build();
        await request(a).post('/api/users/me/deletion-request').set('Authorization', token(ANA)).set('X-Forwarded-For', '203.0.113.9').send({ password: 'correct horse' });
        await as(a, ANA).post('/api/users/me/deletion-request/cancel');
        const rows = prisma.tables.auditLog.filter((r) => /^ACCOUNT_DELETION_(REQUESTED|CANCELLED)$/.test(r.action));
        expect(rows).toHaveLength(2);
        for (const r of rows) {
            expect(r.actorId).toBe(ANA);
            expect(r.actorName).toBeNull();
            expect(r.ipAddress == null).toBe(true);
            expect(JSON.stringify(r)).not.toMatch(/ama10|203\.0\.113/);
        }
    });
});
