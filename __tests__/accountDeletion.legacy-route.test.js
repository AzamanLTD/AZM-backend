/**
 * The older POST /api/users/delete (one step, no password, no grace period) is
 * closed the moment the in-app deletion is switched on, and behaves exactly as
 * before while it is off or when the switch cannot be read.
 */
jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { deleteAccount } = require('../controllers/userController');

function call(prisma, body = { textReason: 'leaving' }) {
    const req = { app: { get: (k) => (k === 'prisma' ? prisma : null) }, user: { id: 10 }, body };
    const res = { statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
    return deleteAccount(req, res).then(() => res);
}

const legacyPrisma = (setting) => ({
    accountDeletionSetting: { findUnique: async () => setting },
    user: { findUnique: async () => ({ id: 10, isDeleted: false }), update: jest.fn(async () => ({})) },
    trade: { count: async () => 0 }, withdrawal: { count: async () => 0 }, susuMember: { count: async () => 0 },
    accountFeedback: { create: async () => ({}) },
    refreshToken: { updateMany: jest.fn(async () => ({ count: 0 })) },
    $transaction: async (ops) => Promise.all(ops),
});

describe('POST /api/users/delete', () => {
    test('is closed once in-app deletion is on, and changes nothing', async () => {
        const prisma = legacyPrisma({ id: 1, enabled: true, dryRun: true, graceDays: 30 });
        const res = await call(prisma);
        expect(res.statusCode).toBe(409);
        expect(res.body).toMatchObject({ success: false, code: 'USE_DELETION_REQUEST' });
        expect(prisma.user.update).not.toHaveBeenCalled();
    });

    test.each([
        ['switched off', { id: 1, enabled: false, dryRun: true, graceDays: 30 }],
        ['no setting row', null],
    ])('is as before when %s', async (_n, setting) => {
        const prisma = legacyPrisma(setting);
        const res = await call(prisma);
        expect(res.statusCode).toBe(200);
        expect(prisma.user.update).toHaveBeenCalled();
    });

    test('is as before when the setting cannot be read', async () => {
        const prisma = legacyPrisma(null);
        prisma.accountDeletionSetting.findUnique = async () => { throw new Error('db'); };
        expect((await call(prisma)).statusCode).toBe(200);
    });

    test('is as before for a database that has no setting table', async () => {
        const prisma = legacyPrisma(null);
        delete prisma.accountDeletionSetting;
        expect((await call(prisma)).statusCode).toBe(200);
    });
});
