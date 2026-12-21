// =============================================================================
// PUT /api/admin/money-settings/:key needs a second factor.
//
// A money-setting write changes quote TTLs, FX spreads and the step-up
// threshold for every user. The route needed only money.settings.write,
// unlike the Fee Lab publish and the other money writes, which also need the
// admin's authenticator code (or, with none set up, their password). Now it
// runs require2FA after the permission check. The full chain on PostgreSQL is
// in admin-money-settings-route-authority.pg.test.js.
// =============================================================================

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
const mockUpdate = jest.fn((req, res) => res.status(200).json({ success: true }));
jest.mock('../controllers/adminMoneySettingsController', () => ({
    getSettings: jest.fn(), getHistory: jest.fn(), updateSetting: (req, res) => mockUpdate(req, res),
    // The value checks before the second factor pass here; they have their
    // own suite (money-settings-precheck.test.js).
    precheckWrite: (req, res, next) => next(),
}));

const bcrypt = require('bcryptjs');

const PASSWORD = 'Confirm-Pass-1';
const HASH = bcrypt.hashSync(PASSWORD, 4);

const prisma = {
    adminRoleAssignment: { findUnique: jest.fn(async () => ({ userId: 7, role: 'FINANCE_ADMIN', assignedAt: new Date('2026-02-01') })) },
    user: {
        findUnique: jest.fn(async ({ select }) => (select && select.password
            ? { password: HASH, isTwoFactorEnabled: false, twoFactorSecret: null }
            : { role: 'ADMIN', isDeleted: false, banStatus: 'ACTIVE', createdAt: new Date('2026-01-01') })),
    },
};

const router = require('../routes/adminRoutes');
const layer = router.stack.find((l) => l.route && l.route.path === '/money-settings/:key' && l.route.methods.put);

// Run the route's own middleware chain as Express does.
async function put(body) {
    let status = 200; let json = null;
    const req = { app: { get: (k) => (k === 'prisma' ? prisma : null) }, user: { id: 7, role: 'ADMIN' }, params: { key: 'quoteTtl.payment_topup' }, body: { ...body } };
    const res = { status(c) { status = c; return this; }, json(b) { json = b; return this; } };
    for (const { handle } of layer.route.stack) {
        let advanced = false;
        await handle(req, res, () => { advanced = true; });
        if (!advanced) break;
    }
    return { status, json };
}

describe('PUT /api/admin/money-settings/:key', () => {
    beforeEach(() => mockUpdate.mockClear());

    test('without the second factor the write is refused and never reaches the controller', async () => {
        const out = await put({ value: 120, note: 'no factor' });
        expect(out.status).toBe(401);
        expect(out.json.code).toBe('PASSWORD_REQUIRED');
        expect(mockUpdate).not.toHaveBeenCalled();
    });

    test('with a wrong password it is refused', async () => {
        const out = await put({ value: 120, note: 'wrong', password: 'nope' });
        expect(out.status).toBe(401);
        expect(mockUpdate).not.toHaveBeenCalled();
    });

    test('with the password the write goes through, and the password is not passed on', async () => {
        const out = await put({ value: 120, note: 'ok', password: PASSWORD });
        expect(out.status).toBe(200);
        expect(mockUpdate).toHaveBeenCalledTimes(1);
        expect(mockUpdate.mock.calls[0][0].body).toEqual({ value: 120, note: 'ok' });
    });
});
