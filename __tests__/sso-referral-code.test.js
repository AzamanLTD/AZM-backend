// =============================================================================
// POST /api/auth/sso — the sign-up referral (influencer) code.
//
// The code was stored as typed, with no check that an influencer holds it,
// and the app never sent it (its box said "Code applied" and did nothing).
// Now: the code counts only when an influencer holds it (any letter case),
// only for a new account, and the answer says whether it was applied.
// =============================================================================

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
let mockApps = [{ name: '[DEFAULT]' }];
let mockVerify = jest.fn();
jest.mock('firebase-admin/app', () => ({ getApps: () => mockApps }));
jest.mock('firebase-admin/auth', () => ({ getAuth: () => ({ verifyIdToken: (...args) => mockVerify(...args) }) }));
jest.mock('../services/authTokenService', () => ({
    issueTokenPair: jest.fn(async () => ({ accessToken: 'a', refreshToken: 'r', refreshExpiresAt: new Date('2026-12-01T00:00:00Z') })),
}));

const PROJECT = 'azaman-app';

function prismaStub({ existingUser = null, influencers = ['KOFI10'] } = {}) {
    return {
        pastUsername: { findUnique: jest.fn(async () => null) },
        user: {
            findUnique: jest.fn(async () => existingUser),
            findFirst: jest.fn(async ({ where }) => {
                const wanted = where.influencerCode && where.influencerCode.equals;
                const hit = influencers.find((c) => c.toLowerCase() === String(wanted).toLowerCase());
                return hit ? { influencerCode: hit } : null;
            }),
            create: jest.fn(async ({ data }) => ({ id: 'new-user-1', ...data })),
            update: jest.fn(async ({ data }) => ({ ...existingUser, ...data })),
        },
    };
}

async function signIn(body, prisma, name = 'New Person') {
    const saved = { ...process.env };
    process.env.SSO_EXPECTED_AUD = PROJECT;
    mockVerify = jest.fn(async () => ({ uid: 'u-1', sub: 'u-1', email: 'new@example.com', name, aud: PROJECT, email_verified: true, firebase: { sign_in_provider: 'google.com' } }));
    try {
        let controller;
        jest.isolateModules(() => { controller = require('../controllers/ssoController'); });
        const res = { statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
        await controller.ssoLogin({ body: { idToken: 'h.p.s', provider: 'google', ...body }, headers: {}, ip: '127.0.0.1', app: { get: () => prisma } }, res);
        return res;
    } finally {
        process.env = saved;
    }
}

test.each(['', 'new@example.com', 'Azaman Support'])('no email fallback for an unusable provider name (%s)', async (name) => {
    const prisma = prismaStub();
    const res = await signIn({}, prisma, name);
    expect(res.body.success).toBe(true);
    expect(res.body.user.displayName).toBeNull();
    expect(prisma.user.create.mock.calls[0][0].data).toMatchObject({ email: 'new@example.com', displayName: null });
});

test("a real influencer's code is applied to a new account, in the influencer's own spelling", async () => {
    const prisma = prismaStub();
    const res = await signIn({ referredByCode: '  kofi10 ' }, prisma);
    expect(res.statusCode).toBe(201);
    expect(prisma.user.create.mock.calls[0][0].data.referredByCode).toBe('KOFI10');
    expect(res.body.referral).toEqual({ code: 'KOFI10', applied: true });
});

test("a member's username invites too, and is recorded without a commission code", async () => {
    const prisma = prismaStub();
    prisma.user.findFirst = jest.fn(async ({ where }) => (where.username?.equals.toLowerCase() === 'kofi_99'
        ? { id: 'u-kofi', username: 'Kofi_99', influencerCode: null, isDeleted: false } : null));
    const res = await signIn({ referredByCode: 'kofi_99' }, prisma);
    expect(prisma.user.create.mock.calls[0][0].data).toMatchObject({ referredByUserId: 'u-kofi' });
    expect(prisma.user.create.mock.calls[0][0].data.referredByCode).toBeUndefined();
    expect(res.body.referral).toEqual({ code: 'Kofi_99', applied: true });
});

test('a code no influencer holds is not stored, and the answer says so', async () => {
    const prisma = prismaStub();
    const res = await signIn({ referredByCode: 'MADEUP' }, prisma);
    expect(res.statusCode).toBe(201);
    expect(prisma.user.create.mock.calls[0][0].data.referredByCode).toBeUndefined();
    expect(res.body.referral).toEqual({ code: 'MADEUP', applied: false, reason: 'UNKNOWN_CODE' });
});

test('an existing account keeps its referrer; the answer says the code is for new accounts', async () => {
    const prisma = prismaStub({ existingUser: { id: 'u-old', email: 'new@example.com', googleId: 'u-1', referredByCode: null, lastLoginAt: null } });
    const res = await signIn({ referredByCode: 'KOFI10' }, prisma);
    expect(res.statusCode).toBe(200);
    expect(prisma.user.update.mock.calls[0][0].data.referredByCode).toBeUndefined();
    expect(res.body.referral).toEqual({ code: 'KOFI10', applied: false, reason: 'EXISTING_ACCOUNT' });
});

test('no code sent, no referral in the answer', async () => {
    const res = await signIn({}, prismaStub());
    expect(res.body.referral).toBeUndefined();
});

test('provider name initializes the profile without replacing an edited name', async () => {
    const fresh = await signIn({}, prismaStub());
    expect(fresh.body.user).toMatchObject({
        identityRequired: true, handleChosen: false, phoneVerified: false, onboardingCompleted: false,
    });
    expect(fresh.body.user.displayName).toBe('New Person');
    expect(fresh.body.user.azamanId).toMatch(/^AZM-/);
    const returning = await signIn({}, prismaStub({ existingUser: {
        id: 'u-2', email: 'new@example.com', displayName: 'Chosen name', googleId: 'u-1',
    } }));
    expect(returning.body.user.identityRequired).toBe(false);
    expect(returning.body.user.displayName).toBe('Chosen name');
});
