// =============================================================================
// Every route for administrators says which right it needs.
//
// The sign-in token says ADMIN for every administrator, whatever their own
// admin role is. A route that asks only "is this an administrator?" is
// therefore open to a read-only one. This walks the routers as they are really
// mounted and refuses any administrator route without a named right.
// =============================================================================

process.env.JWT_SECRET = process.env.JWT_SECRET || 'every-admin-route-secret';
jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const fs = require('fs');
const path = require('path');
const express = require('express');
const jwt = require('jsonwebtoken');
const request = require('supertest');

const { adminOnly } = require('../middleware/authMiddleware');
const { isAdmin } = require('../middleware/adminMiddleware');

// These handlers read the admin's real role themselves, inside the transaction
// that acts (controllers/adminRoleAdminController, adminRbacController), or
// only list the role names.
const DECIDES_INSIDE = new Set([
    'adminRbacRoutes.js GET /roles',
    'adminRbacRoutes.js GET /admins',
    'adminRbacRoutes.js POST /admins',
    'adminRbacRoutes.js POST /admins/:id/role',
    'adminRbacRoutes.js POST /admins/:id/deprovision',
    'adminRbacRoutes.js POST /approvals',
    'adminRbacRoutes.js POST /approvals/:id/approve',
    'adminRbacRoutes.js POST /approvals/:id/reject',
    // What the asking admin may do: their own rights, read from the database.
    'adminRoutes.js GET /me/permissions',
    // Counts, each given only to a role that may open its page.
    'adminRoutes.js GET /system-health/attention',
    // The role is read again with the money, inside the approval itself.
    'adminRoutes.js POST /withdrawals/:id/approve',
    // Every verified role may look a business up; the owner's contacts go only
    // to a role that may see people (admin-business-reads-guarded.test.js).
    'adminRoutes.js GET /businesses',
    'adminRoutes.js GET /marketplace-businesses',
    'adminRoutes.js GET /marketplace-businesses/:bizId',
    // The asking person's own second step.
    'adminRoutes.js POST /2fa/setup',
    'adminRoutes.js POST /2fa/verify',
    'adminRoutes.js POST /2fa/disable',
    'adminRoutes.js GET /2fa/status',
    // Their own password or code, before a grave act.
    'authRoutes.js POST /admin-session/proof',
]);

const isAdminGuard = (fn) => fn === adminOnly || fn === isAdmin;
const routersIn = (mod) => {
    if (typeof mod === 'function' && mod.stack) return [mod];
    return Object.values(mod || {}).filter((v) => typeof v === 'function' && v.stack);
};

function adminRoutesWithoutARight(file) {
    const bare = [];
    let seen = 0;
    for (const router of routersIn(require(path.join('..', 'routes', file)))) {
        const before = [];
        for (const layer of router.stack) {
            if (!layer.route) { before.push(layer.handle); continue; }
            const chain = [...before, ...layer.route.stack.map((l) => l.handle)];
            if (!chain.some(isAdminGuard)) continue;
            for (const method of Object.keys(layer.route.methods)) {
                seen += 1;
                const name = `${file} ${method.toUpperCase()} ${layer.route.path}`;
                if (!chain.some((fn) => fn.adminRight) && !DECIDES_INSIDE.has(name)) bare.push(name);
            }
        }
    }
    return { bare, seen };
}

test('no administrator route is open to every administrator', () => {
    const files = fs.readdirSync(path.join(__dirname, '..', 'routes')).filter((f) => f.endsWith('.js'));
    const bare = [];
    let seen = 0;
    for (const file of files) {
        const source = fs.readFileSync(path.join(__dirname, '..', 'routes', file), 'utf8');
        if (!/adminOnly|isAdmin\b/.test(source)) continue;
        const found = adminRoutesWithoutARight(file);
        bare.push(...found.bare);
        seen += found.seen;
    }
    expect(bare).toEqual([]);
    // The walk really found the routes.
    expect(seen).toBeGreaterThan(100);
});

describe('a read-only administrator', () => {
    const app = express();
    app.use(express.json());
    const ADMIN = { id: 9, role: 'ADMIN', email: 'a@azaman.test', accountStatus: 'ACTIVE', banStatus: 'ACTIVE', isDeleted: false, tokenVersion: 0 };
    let role;
    const touched = [];
    const table = (name) => (name === '$transaction' ? async (work) => work(db) : new Proxy({}, {
        get: (_t, method) => async (args) => {
            if (name === 'user') return args && args.where && args.where.id === ADMIN.id ? ADMIN : null;
            if (name === 'adminRoleAssignment') return { userId: ADMIN.id, role, isActive: true };
            touched.push(`${name}.${String(method)}`);
            return name === 'businessProfile' ? { bizId: 'BIZ-1' } : null;
        },
    }));
    const db = new Proxy({}, { get: (_t, name) => (name === 'then' ? undefined : table(name)) });
    app.set('prisma', db);
    app.use('/susu', require('../routes/adminSusuRoutes'));
    app.use('/shop', require('../routes/adminStorefrontRoutes'));
    app.use('/qr', require('../routes/qrRoutes'));
    app.use('/home', require('../routes/proofOfResidencyRoutes').adminRouter);
    app.use('/vendor', require('../routes/vendorStatsRoutes'));
    app.use('/kyc', require('../routes/kycRoutes'));
    app.use('/journal', require('../routes/journalRoutes'));
    app.use('/money', require('../routes/multiCurrencyRoutes'));
    const rbac = require('../controllers/adminRbacController');
    let spy;
    beforeEach(() => {
        touched.length = 0;
        spy = jest.spyOn(rbac, 'resolveEffectiveAdminRole').mockImplementation(async () => role);
    });
    afterEach(() => spy.mockRestore());

    const ask = (method, url, body = {}) => request(app)[method](url)
        .set('Authorization', `Bearer ${jwt.sign({ id: 9, role: 'ADMIN' }, process.env.JWT_SECRET)}`).send(body);

    test.each([
        ['get', '/susu/members/4'],
        ['post', '/susu/s1/resolve'],
        ['patch', '/shop/b1/disable'],
        ['post', '/shop/b1/revert/v1'],
        ['patch', '/qr/destination'],
        ['delete', '/qr/campaigns/c1'],
        ['post', '/home/4/review'],
        ['post', '/kyc/admin/override'],
        ['get', '/journal/user/4'],
        ['put', '/money/rates'],
    ])('%s %s is refused before anything is read or written', async (method, url) => {
        role = 'READ_ONLY_ADMIN';
        const res = await ask(method, url, { url: 'https://x.example', approve: true });
        expect([url, res.status]).toEqual([url, 403]);
        expect(touched).toEqual([]);
    });

    test.each(['READ_ONLY_ADMIN', 'SUPER_ADMIN'])('retired review handler is absent for %s', async adminRole => {
        role = adminRole;
        const res = await ask('post', '/vendor/applications/a1/review', { approve: true });
        expect(res.status).toBe(404);
        expect(touched).toEqual([]);
    });

    test('a full administrator still passes the same door', async () => {
        role = 'SUPER_ADMIN';
        const res = await ask('patch', '/shop/b1/disable');
        expect(res.status).not.toBe(403);
        expect(touched).toContain('businessProfile.update');
    });
});
