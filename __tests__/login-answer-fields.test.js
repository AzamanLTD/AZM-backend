// =============================================================================
// The login answer says who signed in, and never carries a secret.
//
// The account-lockout check reads only id, password, lockedUntil and
// failedLoginAttempts, and authController.login replaced the user it had read
// with that narrow row. The answer then had no role, username or email, the
// default KYC status and zero balances for everyone, and the daily streak
// restarted at 1 on every login. The admin portal's session login refuses
// any answer whose role is not ADMIN, so every admin was refused ("Admin
// credentials required."); the app stored the role USER for everyone until
// it re-read the account.
//
// The login, the lockout and both portal session bridges run for real here;
// Prisma is a stand-in that answers each select with exactly the selected
// columns, as Prisma does (the stand-ins in the older suites returned whole
// rows, which hid the narrow lockout row).
// =============================================================================

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const bcrypt = require('bcryptjs');
const express = require('express');
const request = require('supertest');
const { ADMIN_ROLES } = require('../controllers/adminRbacController');

const PASSWORD = 'Correct-Horse-1!';
const SECRETS = { twoFactorSecret: 'JBSWY3DPEHPK3PXP', pinHash: '$2a$04$pinpinpinpinpinpinpinuOq0a8wQ7Y4Kq9r2m3n4b5v6c7x8z9y0' };

let hash;
beforeAll(async () => { hash = await bcrypt.hash(PASSWORD, 4); });

function world(rows) {
    const users = rows.map((r, i) => ({
        id: 100 + i,
        tokenVersion: 0,
        failedLoginAttempts: 0,
        lockedUntil: null,
        isDeleted: false,
        banStatus: 'ACTIVE',
        createdAt: new Date('2025-01-01'),
        password: hash,
        ...SECRETS,
        ...r,
    }));
    const pick = (row, select) => (select
        ? Object.fromEntries(Object.keys(select).filter((k) => select[k]).map((k) => [k, row[k]]))
        : { ...row });
    const find = (where = {}) => users.find((u) => (where.id !== undefined ? u.id === where.id : u.email === where.email));
    const prisma = {
        user: {
            findUnique: jest.fn(async ({ where, select } = {}) => { const u = find(where); return u ? pick(u, select) : null; }),
            update: jest.fn(async ({ where, data, select } = {}) => {
                const u = find(where);
                for (const [k, v] of Object.entries(data)) u[k] = v && typeof v === 'object' && 'increment' in v ? (u[k] || 0) + v.increment : v;
                return pick(u, select);
            }),
        },
        refreshToken: { create: jest.fn(async ({ data }) => data) },
        adminRoleAssignment: { findUnique: jest.fn(async () => null) },
    };
    const app = express();
    app.set('prisma', prisma);
    app.use(express.json());
    app.use('/api/auth', require('../routes/authRoutes'));
    return { app, users, prisma };
}

const login = (app, path, email) => request(app).post(`/api/auth${path}`).send({ email, password: PASSWORD });

// Every key, at any depth, of a JSON answer.
const keysOf = (value, out = new Set()) => {
    if (Array.isArray(value)) value.forEach((v) => keysOf(v, out));
    else if (value && typeof value === 'object') for (const [k, v] of Object.entries(value)) { out.add(k); keysOf(v, out); }
    return out;
};
const expectNoSecret = (res) => {
    const keys = keysOf(res.body);
    for (const k of ['password', 'twoFactorSecret', 'pinHash', 'failedLoginAttempts', 'lockedUntil', 'tokenVersion']) {
        expect([k, keys.has(k)]).toEqual([k, false]);
    }
    const text = JSON.stringify(res.body);
    expect(text).not.toContain(hash);
    expect(text).not.toContain(SECRETS.twoFactorSecret);
    expect(text).not.toContain(SECRETS.pinHash);
};

const KWAME = {
    email: 'kwame@example.com',
    username: 'kwame',
    role: 'VENDOR',
    displayName: 'Kwame A.',
    profilePictureUrl: 'https://img.example/kwame.png',
    kycStatus: 'VERIFIED',
    availableBalance: 250.5,
    azmBalance: 40,
    vendorLevel: 'GOLD',
    loyaltyTier: 'PLATINUM',
    onboardingCompleted: true,
    selectedTheme: 'mars',
    tradesCompleted: 17,
    preferredCurrency: 'ghs',
};

describe('POST /api/auth/login', () => {
    test('answers with the account that signed in', async () => {
        const { app } = world([KWAME]);
        const res = await login(app, '/login', KWAME.email);
        expect(res.status).toBe(200);
        const { email, vendorLevel, ...fields } = KWAME;
        expect(vendorLevel).toBe('GOLD');
        expect(res.body.user).not.toHaveProperty('vendorLevel');
        expect(res.body.user).toEqual({ id: 100, email, ...fields, loginStreak: 1 });
    });

    test('carries what the app reads: id, username, email, role and both balances', async () => {
        const { app } = world([KWAME]);
        const { user } = (await login(app, '/login', KWAME.email)).body;
        expect(user).toEqual(expect.objectContaining({ id: 100, username: 'kwame', email: KWAME.email, role: 'VENDOR', azmBalance: 40, availableBalance: 250.5 }));
    });

    test('never carries a secret', async () => {
        const { app } = world([KWAME]);
        expectNoSecret(await login(app, '/login', KWAME.email));
    });

    test('a login on the next day continues the streak', async () => {
        const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000);
        const { app } = world([{ ...KWAME, loginStreak: 4, lastLoginAt: yesterday }]);
        expect((await login(app, '/login', KWAME.email)).body.user.loginStreak).toBe(5);
    });

    test('a wrong password is still refused and counted', async () => {
        const { app, users } = world([KWAME]);
        const res = await request(app).post('/api/auth/login').send({ email: KWAME.email, password: 'Wrong-Horse-1!' });
        expect(res.status).toBe(401);
        expect(users[0].failedLoginAttempts).toBe(1);
    });

    test('a locked account is still refused', async () => {
        const { app } = world([{ ...KWAME, lockedUntil: new Date(Date.now() + 10 * 60 * 1000), failedLoginAttempts: 5 }]);
        const res = await login(app, '/login', KWAME.email);
        expect(res.status).toBe(423);
        expect(res.body.user).toBeUndefined();
    });
});

describe('admin portal session login', () => {
    // Every admin is User.role ADMIN; the specialised role is an assignment.
    const ROLES = ['legacy ADMIN (no assignment)', ...Object.keys(ADMIN_ROLES)];

    test.each(ROLES)('%s can start an admin session', async (role) => {
        const { app, prisma } = world([{ email: 'ops@example.com', username: 'ops', role: 'ADMIN' }]);
        prisma.adminRoleAssignment.findUnique.mockResolvedValue(ADMIN_ROLES[role] ? { userId: 100, role, assignedAt: new Date('2026-01-01') } : null);
        const res = await login(app, '/admin-session/login', 'ops@example.com');
        expect([role, res.status]).toEqual([role, 200]);
        expect(res.body.user).toEqual(expect.objectContaining({ id: 100, username: 'ops', email: 'ops@example.com', role: 'ADMIN' }));
        expect(String(res.headers['set-cookie'])).toMatch(/azm_admin_refresh=/);
        expect(res.body.refreshToken).toBeUndefined();
        expectNoSecret(res);
    });

    test('anyone else is still refused', async () => {
        const { app } = world([KWAME]);
        const res = await login(app, '/admin-session/login', KWAME.email);
        expect(res.status).toBe(403);
        expect(res.headers['set-cookie']).toBeUndefined();
    });
});

describe('business portal session login', () => {
    test('answers with the role and id the portal reads, and no secret', async () => {
        const { app } = world([KWAME]);
        const res = await login(app, '/business-session/login', KWAME.email);
        expect(res.status).toBe(200);
        expect(res.body.user).toEqual(expect.objectContaining({ id: 100, username: 'kwame', email: KWAME.email, role: 'VENDOR' }));
        expectNoSecret(res);
    });
});
