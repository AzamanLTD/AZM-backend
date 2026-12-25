/**
 * App unlock on real PostgreSQL, as production runs without Redis: several
 * servers (each its own service object and its own connection pool) on one
 * database.
 *
 * WHAT THIS PROVES
 *   • a right PIN unlocks, and a PIN can be changed, with no Redis;
 *   • many wrong PINs at once get five answers between them, never more, and
 *     the right PIN is refused after them;
 *   • a right PIN gives the budget back; the budget returns when its window
 *     ends, and later guesses do not make the window longer;
 *   • authenticator codes have a budget of their own;
 *   • a Redis that is configured but unusable, or a database that cannot
 *     answer, refuses the PIN and does not guess;
 *   • POST /security/pin/verify spends the same budget;
 *   • ended windows are deleted, live ones are not.
 */
const { PrismaClient } = require('@prisma/client');
const bcrypt = require('bcryptjs');

const url = process.env.TEST_DATABASE_URL;
if (!url) console.warn('[attempt-limit-store] TEST_DATABASE_URL not set — skipping.');
const run = url ? describe : describe.skip;

run('attempt budgets in PostgreSQL', () => {
    const { AppUnlockService, PIN_MAX_ATTEMPTS } = require('../services/appUnlockService');
    const { AttemptLimitStore } = require('../services/attemptLimitStore');
    const { verifyPin } = require('../controllers/securityController');
    const { seedUser } = require('./helpers/factories');
    const SERVERS = 3;
    let clients;
    let db;

    const unlock = (i = 0, sms = {}) => {
        const prisma = clients[i % SERVERS];
        return new AppUnlockService({ prisma, smsService: { _redisClient: null, _codeStore: { prisma }, isProduction: true, ...sms } });
    };
    const member = async (data = {}) => seedUser(db, { pinHash: await bcrypt.hash('1234', 4), ...data });
    const tries = (n, user, pin) => Promise.all(Array.from({ length: n }, (_, i) => unlock(i).verifyPin(user, pin)));
    const rows = () => db.$queryRaw`SELECT * FROM "AttemptLimit"`;
    const endWindows = () => db.$executeRaw`UPDATE "AttemptLimit" SET "windowEndsAt" = clock_timestamp() - interval '1 second'`;

    beforeAll(() => {
        clients = Array.from({ length: SERVERS }, () => new PrismaClient({ datasources: { db: { url } } }));
        db = clients[0];
    });
    beforeEach(() => db.$executeRaw`DELETE FROM "AttemptLimit"`);
    afterAll(async () => {
        await db.$executeRaw`DELETE FROM "AttemptLimit"`;
        await Promise.all(clients.map((c) => c.$disconnect()));
    });

    test('a right PIN unlocks and leaves no row behind', async () => {
        const user = await member();
        expect(await unlock().verifyPin(user, '1234')).toMatchObject({ ok: true, code: 'PIN_OK' });
        expect(await rows()).toEqual([]);
    });

    test('a PIN can be changed with the current one, and only with it', async () => {
        const user = await member();
        expect(await unlock().setPin(user, { newPin: '4826', currentPin: '0000' })).toMatchObject({ ok: false, code: 'PIN_INVALID' });
        expect(await unlock().setPin(user, { newPin: '4826', currentPin: '1234' })).toMatchObject({ ok: true });
        const now = await db.user.findUnique({ where: { id: user.id } });
        expect(await unlock().verifyPin(now, '4826')).toMatchObject({ ok: true });
    });

    test('wrong PINs sent at once to several servers share one budget', async () => {
        const user = await member();
        const codes = (await tries(20, user, '0000')).map((v) => v.code);
        expect(codes.filter((c) => c === 'PIN_INVALID')).toHaveLength(PIN_MAX_ATTEMPTS - 1);
        expect(codes.filter((c) => c === 'PIN_LOCKED')).toHaveLength(20 - PIN_MAX_ATTEMPTS + 1);
        expect(await unlock(1).verifyPin(user, '1234')).toMatchObject({ ok: false, code: 'PIN_LOCKED', status: 429 });
    });

    test('one member spending a budget does not touch another', async () => {
        const [a, b] = [await member(), await member()];
        await tries(PIN_MAX_ATTEMPTS, a, '0000');
        expect(await unlock().verifyPin(b, '1234')).toMatchObject({ ok: true });
    });

    test('a right PIN gives the budget back', async () => {
        const user = await member();
        await tries(PIN_MAX_ATTEMPTS - 1, user, '0000');
        expect(await unlock()._attemptsLeft(user.id)).toBe(1);
        expect((await unlock().verifyPin(user, '1234')).ok).toBe(true);
        expect(await unlock()._attemptsLeft(user.id)).toBe(PIN_MAX_ATTEMPTS);
    });

    test('the budget returns when the window ends, and guessing on does not extend it', async () => {
        const user = await member();
        await tries(PIN_MAX_ATTEMPTS, user, '0000');
        const [before] = await rows();
        await unlock().verifyPin(user, '0000');
        const [after] = await rows();
        expect(after.windowEndsAt).toEqual(before.windowEndsAt);
        await endWindows();
        expect(await unlock()._attemptsLeft(user.id)).toBe(PIN_MAX_ATTEMPTS);
        expect((await unlock().verifyPin(user, '1234')).ok).toBe(true);
    });

    test('authenticator codes have a budget of their own', async () => {
        const secret = require('speakeasy').generateSecret({ length: 20 }).base32;
        const user = await member({ isTwoFactorEnabled: true, twoFactorSecret: secret });
        const codes = [];
        for (let i = 0; i < 6; i += 1) codes.push((await unlock(i).verifyTotp(user, 'abcdef')).code);
        expect(codes).toEqual(['TOTP_INVALID', 'TOTP_INVALID', 'TOTP_INVALID', 'TOTP_INVALID', 'TOTP_LOCKED', 'TOTP_LOCKED']);
        expect((await unlock().verifyPin(user, '1234')).ok).toBe(true);
    });

    test('a store that cannot be used refuses even the right PIN', async () => {
        const user = await member();
        const refused = { ok: false, code: 'APP_UNLOCK_STATE_UNAVAILABLE', status: 503 };
        // REDIS_URL set but broken: the text service has neither store.
        expect(await unlock(0, { _codeStore: null }).verifyPin(user, '1234')).toMatchObject(refused);
        const down = { $queryRaw: async () => { throw new Error('connection lost'); } };
        expect(await unlock(0, { _codeStore: { prisma: down } }).verifyPin(user, '1234')).toMatchObject(refused);
    });

    test('POST /security/pin/verify spends the same budget', async () => {
        const user = await member();
        const ask = async (pin) => {
            const res = { statusCode: 200, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
            const app = { get: (k) => (k === 'prisma' ? db : { _codeStore: { prisma: db }, isProduction: true }) };
            await verifyPin({ app, user: { id: user.id }, body: { pin } }, res);
            return res;
        };
        expect((await ask('1234')).body).toEqual({ success: true, verified: true });
        expect((await ask('0000')).body).toEqual({ success: true, verified: false });
        await tries(PIN_MAX_ATTEMPTS, user, '0000');
        const locked = await ask('1234');
        expect(locked.statusCode).toBe(429);
        expect(locked.body).toMatchObject({ success: false, code: 'PIN_LOCKED' });
        expect(locked.body.verified).toBeUndefined();
    });

    test('ended windows are deleted, live ones are kept', async () => {
        const store = new AttemptLimitStore(db);
        await store.count('ended', 1000);
        await endWindows();
        await store.count('live', 60000);
        expect(await store.cleanUp()).toBe(1);
        expect(await store.used('live')).toBe(1);
    });
});
