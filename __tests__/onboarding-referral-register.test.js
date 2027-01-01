// =============================================================================
// Referral codes (14 Dec 2026): on email register, and the signed-in "add a
// code" route. No dates or weekdays: the clock is passed in or set relative.
// =============================================================================
jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/authTokenService', () => ({
    issueTokenPair: jest.fn(async () => ({ accessToken: 'a', refreshToken: 'r', refreshExpiresAt: new Date(0) })),
}));

const { makeFakePrisma, schemaFields, writtenKeys } = require('../test-support/onboarding-fake-prisma');
const referrals = require('../services/onboarding/referralService');
const handles = require('../services/onboarding/handleService');
const authController = require('../controllers/authController');
const referralController = require('../controllers/referralController');

const DAY = 24 * 60 * 60 * 1000;
// Everything is relative to "now" (the route reads the live clock), so no test depends on the date.
const NOW = new Date();
const ago = (days) => new Date(NOW.getTime() - days * DAY);
const DEVICE = 'device_AAAAAAAAAAAAAAAA';

const influencer = { id: 50, username: 'ama_k', email: 'ama@x.test', influencerCode: 'AMA10', phoneHash: 'hash-ama' };

const reply = () => ({ statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } });

async function register(body, prisma) {
    const res = reply();
    await authController.register({ body, headers: {}, ip: '127.0.0.1', app: { get: (k) => (k === 'prisma' ? prisma : undefined) } }, res);
    return res;
}
const goodBody = (extra = {}) => ({ username: 'Kofi_99', email: 'kofi@x.test', password: 'Str0ng!Pass', ...extra });

describe('email register: referral code', () => {
    test("a real influencer's code is applied, in its own spelling, with the link recorded", async () => {
        const prisma = makeFakePrisma({ users: [influencer] });
        const res = await register(goodBody({ referredByCode: ' ama10 ' }), prisma);
        expect(res.statusCode).toBe(201);
        expect(res.body.referral).toEqual({ code: 'AMA10', applied: true });
        const created = prisma._writes.find((w) => w.model === 'User' && w.op === 'create').data;
        expect(created).toMatchObject({ referredByCode: 'AMA10', referredByUserId: 50 });
        expect(created.referralAppliedAt).toBeInstanceOf(Date);
    });

    test('an unknown code does not stop the account, and the answer says it was not applied', async () => {
        const prisma = makeFakePrisma({ users: [influencer] });
        const res = await register(goodBody({ referredByCode: 'MADEUP' }), prisma);
        expect(res.statusCode).toBe(201);
        expect(res.body.referral).toEqual({ code: 'MADEUP', applied: false, reason: 'UNKNOWN_CODE' });
        const created = prisma._writes.find((w) => w.model === 'User' && w.op === 'create').data;
        expect(created.referredByCode).toBeUndefined();
        expect(created.referredByUserId).toBeUndefined();
    });

    test('a code from the same phone is refused as not usable', async () => {
        const prisma = makeFakePrisma({ users: [{ ...influencer, phoneNumber: '+233244000111' }] });
        const res = await register(goodBody({ referredByCode: 'AMA10', phoneNumber: '0244000111' }), prisma);
        expect(res.statusCode).toBe(201);
        expect(res.body.referral).toEqual({ code: 'AMA10', applied: false, reason: 'CODE_NOT_USABLE' });
    });

    test('a supplied number cannot claim pending invitations before verification', async () => {
        const prisma = makeFakePrisma();
        prisma.vouchRecord = { updateMany: jest.fn().mockResolvedValue({ count: 1 }) };
        const res = await register(goodBody({ phoneNumber: '+233244000111' }), prisma);
        expect(res.statusCode).toBe(201);
        await new Promise(resolve => setImmediate(resolve));
        expect(prisma.vouchRecord.updateMany).not.toHaveBeenCalled();
    });

    test('a sign-up that sends a phone number works (it used to answer 500) and stores no phone hash', async () => {
        const prisma = makeFakePrisma();
        const res = await register(goodBody({ phoneNumber: '0244000111' }), prisma);
        expect(res.statusCode).toBe(201);
        const created = prisma._writes.find((w) => w.model === 'User' && w.op === 'create').data;
        expect(created.phoneNumber).toBe('0244000111');
        expect(created.phoneHash).toBeNull();
    });

    test('no code sent, no referral in the answer', async () => {
        const res = await register(goodBody(), makeFakePrisma());
        expect(res.statusCode).toBe(201);
        expect(res.body.referral).toBeUndefined();
    });
});

describe('email register: handles', () => {
    test.each(['kofi', '8kofi', '_kofi', 'a'.repeat(25), 'developer', 'member_0123456789ab'])(
        'manual registration cannot issue %s', async (username) => {
            const prisma = makeFakePrisma();
            const res = await register(goodBody({ username }), prisma);
            expect(res.statusCode).toBe(400);
            expect(prisma._writes).toEqual([]);
        },
    );

    test('manual registration saves the lowercase username', async () => {
        const res = await register(goodBody(), makeFakePrisma());
        expect(res.statusCode).toBe(201);
        expect(res.body.user.username).toBe('kofi_99');
    });
    test('a name differing only in letter case is already taken', async () => {
        const prisma = makeFakePrisma({ users: [{ id: 9, username: 'kofi_99', email: 'other@x.test' }] });
        const res = await register(goodBody({ username: 'KOFI_99' }), prisma);
        expect(res.statusCode).toBe(400);
        expect(res.body.message).toBe('Username already taken');
    });

    test("another person's hold blocks the name; the person's own holdId lets them in and the hold is released", async () => {
        const prisma = makeFakePrisma();
        const held = await handles.holdHandle(prisma, 'Kofi_99', DEVICE, { now: new Date() });
        const blocked = await register(goodBody(), prisma);
        expect(blocked.statusCode).toBe(400);
        expect(blocked.body.message).toBe('Username already taken');
        const ok = await register(goodBody({ handleHoldId: held.holdId }), prisma);
        expect(ok.statusCode).toBe(201);
        await new Promise((r) => setImmediate(r));
        expect(prisma._db.holds).toHaveLength(0);
    });

    test('a name somebody left lately is still theirs', async () => {
        const lately = makeFakePrisma({ pastNames: [{ nameKey: 'kofi_99', userId: 9, leftAt: new Date(Date.now() - 86400000) }] });
        const res = await register(goodBody(), lately);
        expect(res.statusCode).toBe(400);
        expect(res.body.message).toBe('Username already taken');
        const longAgo = makeFakePrisma({ pastNames: [{ nameKey: 'kofi_99', userId: 9, leftAt: new Date(Date.now() - 200 * 86400000) }] });
        expect((await register(goodBody(), longAgo)).statusCode).toBe(201);
    });

    test('a reserved name is refused', async () => {
        const res = await register(goodBody({ username: 'support' }), makeFakePrisma());
        expect(res.statusCode).toBe(400);
        expect(res.body.errors).toEqual(['That username is not available']);
    });
});

describe('POST /referrals/apply', () => {
    const me = (over = {}) => ({ id: 7, username: 'kofi', email: 'k@x.test', createdAt: ago(2), phoneHash: null, ...over });
    const apply = async (prisma, code, userId = 7) => {
        const res = reply();
        await referralController.applyCode({ body: { code }, user: { id: userId }, app: { get: () => prisma } }, res);
        return res;
    };

    test('accepted: the link is written first, then the answer names the referrer', async () => {
        const prisma = makeFakePrisma({ users: [influencer, me()] });
        const res = await apply(prisma, ' ama10');
        expect(res.statusCode).toBe(200);
        expect(res.body).toMatchObject({ success: true, applied: true, code: 'AMA10', referrer: { username: 'ama_k' } });
        const row = prisma._db.users.find((u) => u.id === 7);
        expect(row).toMatchObject({ referredByCode: 'AMA10', referredByUserId: 50 });
        expect(row.referralAppliedAt).toBeInstanceOf(Date);
    });

    describe('a username as the code', () => {
        const friend = { id: 60, username: 'Esi_Mensah_Accra2026', email: 'esi@x.test', influencerCode: null, phoneHash: 'hash-esi' };

        test('links the two accounts and stores no commission code', async () => {
            const prisma = makeFakePrisma({ users: [friend, me()] });
            const res = await apply(prisma, 'esi_mensah_accra2026');
            expect(res.body).toMatchObject({ applied: true, code: 'Esi_Mensah_Accra2026' });
            expect(prisma._db.users.find((u) => u.id === 7)).toMatchObject({ referredByCode: null, referredByUserId: 60 });
        });
        test('an issued code wins over a username spelled the same', async () => {
            const prisma = makeFakePrisma({ users: [{ ...friend, username: 'ama10' }, influencer, me()] });
            await apply(prisma, 'AMA10');
            expect(prisma._db.users.find((u) => u.id === 7).referredByUserId).toBe(50);
        });
        test('is held to the same rules: no self, no shared phone, no closed account, no second code', async () => {
            const reason = async (users, code, id) => (await apply(makeFakePrisma({ users }), code, id)).body.reason;
            expect(await reason([me()], 'kofi')).toBe('CODE_NOT_USABLE');
            expect(await reason([friend, me({ phoneHash: 'hash-esi' })], friend.username)).toBe('CODE_NOT_USABLE');
            expect(await reason([{ ...friend, isDeleted: true }, me()], friend.username)).toBe('UNKNOWN_CODE');
            expect(await reason([friend, me({ referredByUserId: 51 })], friend.username)).toBe('ALREADY_HAS_CODE');
        });
        test('a name the server made up is not a code', async () => {
            const username = 'member_0123456789ab';
            expect((await apply(makeFakePrisma({ users: [{ ...friend, username }, me()] }), username)).body.reason).toBe('UNKNOWN_CODE');
            expect(referrals.inviteCodeOf({ username, influencerCode: null })).toBeNull();
            expect(referrals.inviteCodeOf(friend)).toBe(friend.username);
            expect(referrals.inviteCodeOf(influencer)).toBe('AMA10');
        });
    });

    test('unknown code: 404, nothing written, no handle revealed', async () => {
        const prisma = makeFakePrisma({ users: [influencer, me()] });
        const res = await apply(prisma, 'ZZZZ99');
        expect(res.statusCode).toBe(404);
        expect(res.body).toMatchObject({ success: false, applied: false, reason: 'UNKNOWN_CODE' });
        expect(JSON.stringify(res.body)).not.toMatch(/ama_k|referrer/);
        expect(prisma._writes).toHaveLength(0);
    });

    test('a malformed code is just unknown', async () => {
        const prisma = makeFakePrisma({ users: [influencer, me()] });
        expect((await apply(prisma, 'a b')).body.reason).toBe('UNKNOWN_CODE');
        expect((await apply(prisma, 'ab')).body.reason).toBe('UNKNOWN_CODE');
    });

    test('no code: 400', async () => {
        const res = await apply(makeFakePrisma({ users: [me()] }), '   ');
        expect(res.statusCode).toBe(400);
        expect(res.body.reason).toBe('CODE_REQUIRED');
    });

    test('one code per account', async () => {
        const prisma = makeFakePrisma({ users: [influencer, { ...influencer, id: 51, username: 'yaw', influencerCode: 'YAW10', phoneHash: null }, me({ referredByCode: 'YAW10', referredByUserId: 51 })] });
        const res = await apply(prisma, 'AMA10');
        expect(res.statusCode).toBe(409);
        expect(res.body.reason).toBe('ALREADY_HAS_CODE');
        expect(prisma._db.users.find((u) => u.id === 7).referredByCode).toBe('YAW10');
    });

    test('self-referral is refused, vaguely', async () => {
        const prisma = makeFakePrisma({ users: [{ ...influencer, createdAt: ago(1) }] });
        const res = await apply(prisma, 'AMA10', 50);
        expect(res.statusCode).toBe(422);
        expect(res.body.reason).toBe('CODE_NOT_USABLE');
        expect(res.body.message).toBe("This code can't be used on your account.");
        expect(prisma._writes).toHaveLength(0);
    });

    test('a shared phone is refused the same way', async () => {
        const prisma = makeFakePrisma({ users: [influencer, me({ phoneHash: 'hash-ama' })] });
        const res = await apply(prisma, 'AMA10');
        expect(res.statusCode).toBe(422);
        expect(res.body.reason).toBe('CODE_NOT_USABLE');
    });

    test('a deleted influencer account no longer has a usable code', async () => {
        const prisma = makeFakePrisma({ users: [{ ...influencer, isDeleted: true }, me()] });
        expect((await apply(prisma, 'AMA10')).body.reason).toBe('UNKNOWN_CODE');
    });

    describe('the apply window', () => {
        const run = (createdDaysAgo, settings) => referrals.applyCodeToAccount(
            makeFakePrisma({ users: [influencer, me({ createdAt: ago(createdDaysAgo) })], settings }), 7, 'AMA10', { now: NOW });

        test('inside the default 7 days it works, just after it does not', async () => {
            expect((await run(6.9, null)).ok).toBe(true);
            const late = await run(7.1, null);
            expect(late).toMatchObject({ ok: false, status: 409, reason: 'WINDOW_CLOSED', windowDays: 7 });
        });

        test('the window is the admin setting', async () => {
            expect((await run(10, { referralApplyWindowDays: 14 })).ok).toBe(true);
            expect((await run(10, { referralApplyWindowDays: 3 })).reason).toBe('WINDOW_CLOSED');
        });

        test('a missing or nonsense setting falls back to 7', async () => {
            expect((await run(8, { referralApplyWindowDays: 0 })).reason).toBe('WINDOW_CLOSED');
            expect((await run(8, {})).reason).toBe('WINDOW_CLOSED');
        });
    });

    test('two quick taps link once', async () => {
        const prisma = makeFakePrisma({ users: [influencer, me()] });
        const [a, b] = await Promise.all([
            referrals.applyCodeToAccount(prisma, 7, 'AMA10', { now: NOW }),
            referrals.applyCodeToAccount(prisma, 7, 'AMA10', { now: NOW }),
        ]);
        expect([a.ok, b.ok].filter(Boolean)).toHaveLength(1);
    });
});

describe('written columns exist in schema.prisma', () => {
    test('register and apply write only real User columns', async () => {
        const prisma = makeFakePrisma({ users: [influencer, { id: 7, username: 'kofi', email: 'k@x.test', createdAt: ago(1), phoneHash: null }] });
        await register(goodBody({ referredByCode: 'AMA10' }), prisma);
        await referrals.applyCodeToAccount(prisma, 7, 'AMA10', { now: NOW });
        const fields = schemaFields('User');
        const missing = writtenKeys(prisma, 'User').filter((k) => !fields.has(k));
        expect(missing).toEqual([]);
    });

    test('the settings column and the new columns are in the schema, the migration and the installer DDL', () => {
        const fs = require('fs');
        const path = require('path');
        const { ONBOARDING_ENDPOINTS_DDL } = require('../infra/lib/onboardingEndpointsDdl');
        const migration = fs.readFileSync(path.join(__dirname, '..', 'prisma', 'migrations', '20261214120000_onboarding_endpoints', 'migration.sql'), 'utf8');
        const ddl = ONBOARDING_ENDPOINTS_DDL.join('\n');
        const expected = [
            ['User', 'howHeard'], ['User', 'howHeardDetail'], ['User', 'onboardingInterests'],
            ['User', 'referredByUserId'], ['User', 'referralAppliedAt'], ['GlobalSettings', 'referralApplyWindowDays'],
            ['HandleHold', 'id'], ['HandleHold', 'handle'], ['HandleHold', 'handleKey'], ['HandleHold', 'deviceId'],
            ['HandleHold', 'expiresAt'], ['HandleHold', 'createdAt'],
        ];
        for (const [model, col] of expected) {
            expect(schemaFields(model).has(col)).toBe(true);
            expect(migration).toContain(`"${col}"`);
            expect(ddl).toContain(`"${col}"`);
        }
        // The installer is hooked into the release chain's installer.
        expect(fs.readFileSync(path.join(__dirname, '..', 'infra', 'install-business-os-overlay.js'), 'utf8')).toContain('onboardingEndpointsDdl');
        for (const s of ONBOARDING_ENDPOINTS_DDL) expect(s).not.toMatch(/\b(DROP|UPDATE|DELETE|TRUNCATE)\b/i);
    });
});

test.each(['ama.mensah+shop@example.com', 'abcdefgh@privaterelay.appleid.com', '0240000000@example.com'])('automatic registration generates a handle without deriving a public name from %s', async (email) => {
    const { registerSchema } = require('../services/validation/authSchemas');
    const body = goodBody({ username: undefined, automaticHandle: true, email });
    expect(registerSchema.safeParse(body).success).toBe(true);
    expect(registerSchema.safeParse({ ...body, automaticHandle: false }).success).toBe(false);
    const res = await register(body, makeFakePrisma({ users: [] }));
    expect(res.statusCode).toBe(201);
    expect(res.body.user.username).toMatch(/^member_[a-f0-9]{12}$/);
    expect(res.body.user.displayName).toBeNull();
});

test('addresses, missing names and staff impersonation stay out of profile names', () => {
    const { accountName } = require('../services/accountNames');
    expect(accountName('abcdefgh@privaterelay.appleid.com')).toBeNull();
    expect(accountName('0240000000@example.com')).toBeNull();
    expect(accountName('  ')).toBeNull();
    expect(accountName('Azaman Support')).toBeNull();
    expect(accountName('  Ama   Mensah ')).toBe('Ama Mensah');
});
