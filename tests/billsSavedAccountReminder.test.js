// tests/billsSavedAccountReminder.test.js
// The saved-account routes carry the member's own due-day reminder end to end:
// the request body reaches the service, the response labels the source, and an
// invalid day is a 400 with nothing written.

const crypto = require('crypto');

process.env.SAVED_SERVICE_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
process.env.SAVED_SERVICE_FINGERPRINT_KEY = crypto.randomBytes(32).toString('hex');
process.env.SAVED_SERVICE_ENCRYPTION_KEY_VERSION = '1';

const controller = require('../controllers/billsSavedAccountController');

/** Resolves once the handler has answered, because `wrap` returns nothing. */
function call(handler, req) {
    return new Promise((resolve, reject) => {
        const res = {
            statusCode: null,
            status(code) { this.statusCode = code; return this; },
            json(body) { resolve({ status: this.statusCode, body }); return this; },
        };
        handler(req, res, reject);
    });
}

function makePrisma() {
    const rows = [];
    return {
        rows,
        savedServiceAccount: {
            findFirst: jest.fn(async ({ where }) => rows.find((r) => Object.entries(where)
                .every(([k, v]) => r[k] === v)) || null),
            findMany: jest.fn(async ({ where }) => rows.filter((r) => r.userId === where.userId)),
            create: jest.fn(async ({ data }) => {
                const row = { id: `acc-${rows.length + 1}`, isPrimary: false, verifiedAt: null,
                    lastUsedAt: null, createdAt: new Date(), updatedAt: new Date(), ...data };
                rows.push(row);
                return row;
            }),
            update: jest.fn(async ({ where, data }) => {
                const row = rows.find((r) => r.id === where.id);
                Object.assign(row, data);
                return row;
            }),
            updateMany: jest.fn(async () => ({ count: 0 })),
        },
        async $transaction(fn) { return fn(this); },
    };
}

function req(prisma, { body = {}, params = {}, userId = 7 } = {}) {
    return { app: { get: () => prisma }, user: { id: userId }, body, params };
}

const ECG = { serviceCode: 'ECG_PREPAID', providerCode: 'ECG', accountFields: { meterNumber: '1234567890' } };

describe('saved-account routes: the member due-day reminder', () => {
    test('POST stores the day and answers with the member as its source', async () => {
        const prisma = makePrisma();
        const out = await call(controller.createSavedAccount,
            req(prisma, { body: { ...ECG, reminderDayOfMonth: 15 } }));
        expect(out.status).toBe(201);
        expect(out.body.data.account.dueReminder).toEqual({ dayOfMonth: 15, source: 'MEMBER' });
        expect(prisma.savedServiceAccount.create.mock.calls[0][0].data.reminderDayOfMonth).toBe(15);
    });

    test('POST without a reminder answers null', async () => {
        const prisma = makePrisma();
        const out = await call(controller.createSavedAccount, req(prisma, { body: ECG }));
        expect(out.status).toBe(201);
        expect(out.body.data.account.dueReminder).toBeNull();
    });

    test('POST with an impossible day is a 400 and writes nothing', async () => {
        const prisma = makePrisma();
        const out = await call(controller.createSavedAccount,
            req(prisma, { body: { ...ECG, reminderDayOfMonth: 32 } }));
        expect(out.status).toBe(400);
        expect(out.body).toMatchObject({ success: false, code: 'INVALID_REMINDER_DAY' });
        expect(prisma.savedServiceAccount.create).not.toHaveBeenCalled();
    });

    test('PATCH sets and clears the reminder; GET lists it', async () => {
        const prisma = makePrisma();
        const created = await call(controller.createSavedAccount, req(prisma, { body: ECG }));
        const id = created.body.data.account.id;

        const set = await call(controller.updateSavedAccount,
            req(prisma, { params: { id }, body: { reminderDayOfMonth: 3 } }));
        expect(set.status).toBe(200);
        expect(set.body.data.account.dueReminder).toEqual({ dayOfMonth: 3, source: 'MEMBER' });

        const listed = await call(controller.listSavedAccounts, req(prisma));
        expect(listed.body.data.accounts[0].dueReminder).toEqual({ dayOfMonth: 3, source: 'MEMBER' });

        const cleared = await call(controller.updateSavedAccount,
            req(prisma, { params: { id }, body: { reminderDayOfMonth: null } }));
        expect(cleared.body.data.account.dueReminder).toBeNull();
    });

    test('PATCH on another member\'s account is a 404', async () => {
        const prisma = makePrisma();
        const created = await call(controller.createSavedAccount, req(prisma, { body: ECG }));
        const out = await call(controller.updateSavedAccount, req(prisma, {
            userId: 8, params: { id: created.body.data.account.id }, body: { reminderDayOfMonth: 3 },
        }));
        expect(out.status).toBe(404);
        expect(prisma.rows[0].reminderDayOfMonth).toBeNull();
    });
});
