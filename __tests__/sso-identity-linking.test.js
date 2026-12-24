// =============================================================================
// POST /api/auth/sso: which account a verified Firebase identity may reach.
// The provider must match the signed token, an email match needs a verified
// email, and a linked identity is never replaced.
// =============================================================================

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../middleware/accountLockout', () => ({
    checkLockout: jest.fn(), recordFailedAttempt: jest.fn(),
}));
jest.mock('../src/services/totpStepClaimService', () => ({
    verifyAndClaimTotp: async ({token}) => ({ok: token === '867530'}),
}));
let mockClaims = {};
jest.mock('firebase-admin/app', () => ({ getApps: () => [{ name: '[DEFAULT]' }] }));
jest.mock('firebase-admin/auth', () => ({ getAuth: () => ({ verifyIdToken: async () => mockClaims }) }));
jest.mock('../services/authTokenService', () => ({
    issueTokenPair: jest.fn(async () => ({ accessToken: 'a', refreshToken: 'r', refreshExpiresAt: new Date('2026-12-01T00:00:00Z') })),
}));

delete process.env.FIREBASE_PROJECT_ID;
delete process.env.SSO_EXPECTED_AUD;
const { issueTokenPair } = require('../services/authTokenService');
const { ssoLogin } = require('../controllers/ssoController');

const EMAIL = 'ama@example.com';

const account = (over = {}) => ({
    id: 7, email: EMAIL, password: '', googleId: null, appleId: null,
    displayName: 'Ama', lastLoginAt: null, isDeleted: false, ...over,
});

// Answers findUnique by the column asked for, as the database would.
function prismaStub(rows = []) {
    return {
        user: {
            findUnique: jest.fn(async ({ where }) => {
                const [[key, value]] = Object.entries(where);
                return rows.find((r) => r[key] === value) || null;
            }),
            create: jest.fn(async ({ data }) => ({ id: 99, ...data })),
            update: jest.fn(async ({ data }) => ({ ...rows[0], ...data })),
        },
    };
}

async function signIn(prisma, { provider = 'google', claims = {}, proof = {} } = {}) {
    mockClaims = {
        uid: 'uid-1', email: EMAIL, email_verified: true,
        firebase: { sign_in_provider: `${provider}.com` }, ...claims,
    };
    const res = { statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
    await ssoLogin({ body: { idToken: 't', provider, ...proof }, headers: {}, app: { get: () => prisma } }, res);
    return res;
}

function expectRefused(res, prisma, status, code) {
    expect(res.statusCode).toBe(status);
    expect(res.body.code).toBe(code);
    expect(prisma.user.create).not.toHaveBeenCalled();
    expect(prisma.user.update).not.toHaveBeenCalled();
    expect(issueTokenPair).not.toHaveBeenCalled();
}

beforeEach(() => issueTokenPair.mockClear());

describe('the provider must match the signed token', () => {
    test.each([
        ['google', 'apple.com'],
        ['apple', 'google.com'],
        ['google', 'password'],
        ['google', 'custom'],
        ['apple', undefined],
    ])('button %s, token signed in with %s', async (provider, signInProvider) => {
        const prisma = prismaStub();
        const res = await signIn(prisma, { provider, claims: { firebase: { sign_in_provider: signInProvider } } });
        expectRefused(res, prisma, 401, 'SSO_PROVIDER_MISMATCH');
        expect(prisma.user.findUnique).not.toHaveBeenCalled();
    });

    test('a token with no UID reaches no account', async () => {
        const prisma = prismaStub();
        const res = await signIn(prisma, { claims: { uid: '' } });
        expectRefused(res, prisma, 401, 'SSO_TOKEN_INVALID');
    });
});

describe.each(['google', 'apple'])('linking with %s', (provider) => {
    const column = `${provider}Id`;
    const otherColumn = provider === 'google' ? 'appleId' : 'googleId';

    test.each([false, undefined, 'true'])('email_verified=%s cannot create or link', async (flag) => {
        for (const rows of [[], [account()]]) {
            const prisma = prismaStub(rows);
            const res = await signIn(prisma, { provider, claims: { email_verified: flag } });
            expectRefused(res, prisma, 403, 'SSO_EMAIL_UNVERIFIED');
        }
    });

    test('a different UID already linked for this provider is kept', async () => {
        const prisma = prismaStub([account({ [column]: 'uid-old' })]);
        const res = await signIn(prisma, { provider });
        expectRefused(res, prisma, 409, 'SSO_LINK_CONFLICT');
    });

    test('a different UID linked for the other provider blocks an email link', async () => {
        const prisma = prismaStub([account({ [otherColumn]: 'uid-old' })]);
        const res = await signIn(prisma, { provider });
        expectRefused(res, prisma, 409, 'SSO_LINK_CONFLICT');
    });

    test('a password account is not claimed by email', async () => {
        const prisma = prismaStub([account({ password: '$2a$12$hash' })]);
        const res = await signIn(prisma, { provider });
        expectRefused(res, prisma, 409, 'SSO_LINK_REQUIRED');
    });

    test('a deleted account gets no session', async () => {
        const prisma = prismaStub([account({ [column]: 'uid-1', isDeleted: true })]);
        const res = await signIn(prisma, { provider });
        expectRefused(res, prisma, 403, 'ACCOUNT_UNAVAILABLE');
    });

    test('a banned identity cannot open a session', async () => {
        const prisma = prismaStub([account({[column]: 'uid-1', banStatus:'BANNED'})]);
        expectRefused(await signIn(prisma, {provider}), prisma, 403, 'ACCOUNT_UNAVAILABLE');
    });

    test('linking requires both the original password and any enabled second factor', async () => {
        const password = require('bcryptjs').hashSync('local test', 4);
        const prisma = prismaStub([account({ password, isTwoFactorEnabled: true })]);
        expectRefused(await signIn(prisma,{provider}),prisma,409,'SSO_LINK_AND_TOTP_REQUIRED');
        expectRefused(await signIn(prisma,{provider,proof:{password:'wrong'}}),prisma,403,'SSO_LINK_DENIED');
        const lock = require('../middleware/accountLockout');
        expect(lock.recordFailedAttempt).toHaveBeenCalledWith(prisma, 7);
        lock.checkLockout.mockRejectedValueOnce({isLocked:true, message:'Locked'});
        expectRefused(await signIn(prisma,{provider,proof:{password:'local test'}}),prisma,423,'SSO_LINK_LOCKED');
        expectRefused(await signIn(prisma,{provider,proof:{password:'local test',totpToken:'123456'}}),prisma,403,'SSO_TOTP_DENIED');
        const result = await signIn(prisma,{provider,proof:{password:'local test',totpToken:'867530'}});
        expect(result.statusCode).toBe(200);
        expect(prisma.user.update.mock.calls[0][0].where.password).toBe(password);
        expect(prisma.user.update.mock.calls[0][0].data[column]).toBe('uid-1');
    });

    test('linked identities still require their second factor', async () => {
        const prisma = prismaStub([account({ [column]: 'uid-1', isTwoFactorEnabled: true })]);
        expectRefused(await signIn(prisma,{provider}),prisma,403,'SSO_TOTP_REQUIRED');
    });

    test('an already linked password account still signs in', async () => {
        const prisma = prismaStub([account({ [column]: 'uid-1', password: '$2a$12$hash' })]);
        const res = await signIn(prisma, { provider });
        expect(res.statusCode).toBe(200);
        expect(prisma.user.update.mock.calls[0][0].where).toEqual({ id: 7, [column]: 'uid-1', isDeleted: false, banStatus: 'ACTIVE', isTwoFactorEnabled: undefined });
        expect(prisma.user.update.mock.calls[0][0].data[column]).toBeUndefined();
    });

    test('the same Firebase UID under the other provider links, even on a password account', async () => {
        const prisma = prismaStub([account({ [otherColumn]: 'uid-1', password: '$2a$12$hash' })]);
        const res = await signIn(prisma, { provider, claims: { email: 'relay@privaterelay.appleid.com' } });
        expect(res.statusCode).toBe(200);
        expect(prisma.user.create).not.toHaveBeenCalled();
        expect(prisma.user.update.mock.calls[0][0].data[column]).toBe('uid-1');
    });

    test('a passwordless unlinked account links only while the column is still empty', async () => {
        const prisma = prismaStub([account()]);
        const res = await signIn(prisma, { provider });
        expect(res.statusCode).toBe(200);
        expect(prisma.user.update.mock.calls[0][0].where).toEqual({ id: 7, AND: [{ [column]: null }, { [otherColumn]: null }], email: EMAIL, password: '', isDeleted: false, banStatus: 'ACTIVE', isTwoFactorEnabled: undefined });
        expect(prisma.user.update.mock.calls[0][0].data[column]).toBe('uid-1');
    });

    test('losing the link race issues no session', async () => {
        const prisma = prismaStub([account()]);
        prisma.user.update.mockRejectedValue(Object.assign(new Error('no row'), { code: 'P2025' }));
        const res = await signIn(prisma, { provider });
        expect(res.statusCode).toBe(409);
        expect(res.body.code).toBe('SSO_LINK_CONFLICT');
        expect(issueTokenPair).not.toHaveBeenCalled();
    });
});
