/**
 * Texted codes on real PostgreSQL, as production runs without Redis: several
 * servers (each its own service object and its own connection pool) on one
 * database. The carrier is a stand-in that remembers what it was given.
 *
 * WHAT THIS PROVES
 *   • many sends at once text one code; the 30 second gap and the hourly cap
 *     hold across servers;
 *   • a right code sent many times at once is accepted once;
 *   • many guesses at once get three answers between them, never more, and a
 *     right code that arrives after them is refused;
 *   • a code sent by one server is checked by another; it expires; a newer code
 *     replaces it; a text that was not sent leaves nothing to check;
 *   • no row holds a number or a code; old rows are deleted, live ones are not;
 *   • a number proved on a second account leaves the first, also when two
 *     accounts prove it at the same moment, so it never finds two people.
 */
const { PrismaClient } = require('@prisma/client');

const url = process.env.TEST_DATABASE_URL;
if (!url) console.warn('[sms-code-store] TEST_DATABASE_URL not set — skipping.');
const run = url ? describe : describe.skip;

run('texted codes in PostgreSQL', () => {
    const ENV = ['NODE_ENV', 'REDIS_URL', 'SMS_PROVIDER', 'OTP_HASH_SECRET', 'ARKESEL_API_KEY', 'ARKESEL_SENDER_ID'];
    const saved = {};
    const SECRET = 'test-only-otp-digest-secret-32chars';
    const SERVERS = 3;
    let clients;
    let db;
    let servers;
    let texts;
    let seq = 0;
    // Numbers in a range Ghana does not issue.
    const nextPhone = () => { seq += 1; return `+233900${String(100000 + seq)}`; };
    const at = (i) => servers[i % SERVERS];
    const codeFor = (phone) => texts.filter((t) => t.phone === phone).pop()?.code;
    const wrongFor = (code, n = 1) => String((Number(code) + n) % 1000000).padStart(6, '0');
    const together = (n, fn) => Promise.all(Array.from({ length: n }, (_, i) => fn(i)));
    const refusal = (promise) => promise.then(() => 'SENT', (err) => err.code);

    beforeAll(async () => {
        ENV.forEach((k) => { saved[k] = process.env[k]; });
        delete process.env.REDIS_URL;
        Object.assign(process.env, {
            NODE_ENV: 'production', SMS_PROVIDER: 'arkesel', OTP_HASH_SECRET: SECRET,
            ARKESEL_API_KEY: 'test-only-key-never-sent-anywhere', ARKESEL_SENDER_ID: 'AZAMAN',
        });
        const SMSService = require('../services/smsService');
        clients = Array.from({ length: SERVERS }, () => new PrismaClient({ datasources: { db: { url } } }));
        db = clients[0];
        servers = clients.map((prisma) => {
            const service = new SMSService({ prisma });
            service._sendSMS = async (phone, message) => {
                texts.push({ phone, code: message.match(/\d{6}/)[0] });
                return { success: true, provider: 'arkesel', status: 'sent' };
            };
            return service;
        });
        // Only what production has: everything else is back to the test setup.
        process.env.NODE_ENV = 'test';
    });

    const cleanup = async () => {
        await db.$executeRaw`DELETE FROM "SmsCode"`;
        await db.$executeRaw`DELETE FROM "SmsCodeSendLimit"`;
        await db.user.deleteMany({ where: { username: { startsWith: 'smscode-user' } } });
    };
    beforeEach(async () => { texts = []; await cleanup(); });
    afterAll(async () => {
        await cleanup();
        await Promise.all(clients.map((c) => c.$disconnect()));
        ENV.forEach((k) => { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; });
    });

    test('the database is the store, and this server can text codes', () => {
        expect(servers[0]._redisClient).toBeNull();
        expect(servers[0].codeDeliveryProblem()).toBeNull();
        expect(servers[0].unlockDeliverability()).toEqual({ available: true, reason: null });
    });

    test('correcting a member phone retires the prior destination across all servers', async () => {
        const old = nextPhone();
        const current = nextPhone();
        const member = { userId: 103 };
        await at(0).sendOTP(old, 6, 5, member);
        await at(1).sendOTP(current, 6, 5, member);
        expect(await at(2).verifyOTP(old, codeFor(old), member)).toMatchObject({ success: false });
        expect(await at(2).verifyOTP(current, codeFor(current), { userId: 104 })).toMatchObject({ success: false });
        const answers = await together(12, (i) => at(i).verifyOTP(current, codeFor(current), member));
        expect(answers.filter((answer) => answer.success)).toHaveLength(1);
    });

    test('a carrier refusal on one server cannot revoke a correction on another', async () => {
        const old = nextPhone();
        const current = nextPhone();
        const member = { userId: 105 };
        const failing = Object.create(at(0));
        failing._sendSMS = async () => {
            await at(1).sendOTP(current, 6, 5, member);
            throw new Error('old delivery refused');
        };
        await expect(failing.sendOTP(old, 6, 5, member)).rejects.toThrow('old delivery refused');
        expect(await at(2).verifyOTP(current, codeFor(current), member)).toMatchObject({ success: true });
    });

    test('a late rejection cannot remove a resend with the same number and digits', async () => {
        const phone = nextPhone();
        const member = { userId: 106 };
        const failing = Object.create(at(0));
        const retry = Object.create(at(1));
        failing._generateOTP = retry._generateOTP = () => '045817';
        failing._sendSMS = async () => {
            await db.$executeRaw`UPDATE "SmsCodeSendLimit" SET "lastSentAt" = "lastSentAt" - interval '31 seconds'`;
            await retry.sendOTP(phone, 6, 5, member);
            throw new Error('first attempt refused');
        };
        await expect(failing.sendOTP(phone, 6, 5, member)).rejects.toThrow('first attempt refused');
        expect(await at(2).verifyOTP(phone, '045817', member)).toMatchObject({ success: true });
    });

    test('thirty sends at once from three servers text one code', async () => {
        const phone = nextPhone();
        const answers = await together(30, (i) => refusal(at(i).sendOTP(phone)));
        expect(answers.filter((a) => a === 'SENT')).toHaveLength(1);
        expect(answers.filter((a) => a === 'OTP_RESEND_TOO_SOON')).toHaveLength(29);
        expect(texts).toHaveLength(1);
        expect(servers.map((s) => s.otpStore.size + s._sendThrottle.size)).toEqual([0, 0, 0]);
    });

    test('a refused send says how long to wait', async () => {
        const phone = nextPhone();
        await at(0).sendOTP(phone);
        const err = await at(1).sendOTP(phone).catch((e) => e);
        expect(err.code).toBe('OTP_RESEND_TOO_SOON');
        expect(err.retryAfterMs).toBeGreaterThan(20000);
        expect(err.retryAfterMs).toBeLessThanOrEqual(30000);
    });

    test('the hourly cap holds however many ask at once, and ends with the hour', async () => {
        const phone = nextPhone();
        const passGap = () => db.$executeRaw`UPDATE "SmsCodeSendLimit" SET "lastSentAt" = "lastSentAt" - interval '31 seconds'`;
        for (let i = 0; i < 4; i += 1) {
            await at(i).sendOTP(phone);
            await passGap();
        }
        const last = await together(12, (i) => refusal(at(i).sendOTP(phone)));
        expect(last.filter((a) => a === 'SENT')).toHaveLength(1);
        await passGap();
        const over = await together(6, (i) => refusal(at(i).sendOTP(phone)));
        expect(new Set(over)).toEqual(new Set(['OTP_SEND_LIMIT_EXCEEDED']));
        expect(texts).toHaveLength(5);

        await db.$executeRaw`UPDATE "SmsCodeSendLimit" SET "windowEndsAt" = clock_timestamp() - interval '1 second'`;
        const fresh = await together(6, (i) => refusal(at(i).sendOTP(phone)));
        expect(fresh.filter((a) => a === 'SENT')).toHaveLength(1);
        expect(await db.$queryRaw`SELECT "sentInWindow" AS n FROM "SmsCodeSendLimit"`).toEqual([{ n: 1 }]);
    });

    test('the caps per number and per address hold however many ask at once', async () => {
        const phone = nextPhone();
        const same = await together(20, (i) => refusal(at(i).allowCodeText({ userId: 200 + i, phoneNumber: phone, ipAddress: `203.0.113.${i}` })));
        expect(same.filter((a) => a === 'SENT')).toHaveLength(8);
        expect(same.filter((a) => a === 'OTP_NUMBER_LIMIT_EXCEEDED')).toHaveLength(12);

        const near = await together(70, (i) => refusal(at(i).allowCodeText({ userId: 300 + i, phoneNumber: nextPhone(), ipAddress: '203.0.113.77' })));
        expect(near.filter((a) => a === 'SENT')).toHaveLength(60);
        expect(near.filter((a) => a === 'OTP_ADDRESS_LIMIT_EXCEEDED')).toHaveLength(10);
        const rows = JSON.stringify(await db.$queryRaw`SELECT "key" FROM "SmsCodeSendLimit"`);
        expect(rows).not.toContain('203.0.113');
        expect(rows).not.toContain(phone.slice(4));
    });

    test('the caps per account and per server hold however many ask at once', async () => {
        const ask = (i, userId) => refusal(at(i).allowCodeText({ userId, phoneNumber: nextPhone() }));
        const mine = await together(30, (i) => ask(i, 1));
        expect(mine.filter((a) => a === 'SENT')).toHaveLength(10);
        expect(mine.filter((a) => a === 'OTP_ACCOUNT_LIMIT_EXCEEDED')).toHaveLength(20);
        expect(await ask(0, 2)).toBe('SENT');

        servers.forEach((s) => { s._codesPerServer = 14; });
        try {
            const others = await together(20, (i) => ask(i, 100 + i));
            expect(others.filter((a) => a === 'SENT')).toHaveLength(3);
            expect(others.filter((a) => a === 'SMS_DAILY_CAP_REACHED')).toHaveLength(17);
        } finally {
            servers.forEach((s) => { s._codesPerServer = 1000; });
        }

        // A day later the account may ask again.
        await db.$executeRaw`UPDATE "SmsCodeSendLimit" SET "windowEndsAt" = clock_timestamp() - interval '1 second'`;
        expect(await ask(0, 1)).toBe('SENT');
    });

    test('a right code sent thirty times at once is accepted once, by any server', async () => {
        const phone = nextPhone();
        await at(0).sendOTP(phone);
        const code = codeFor(phone);
        const answers = await together(30, (i) => at(i + 1).verifyOTP(phone, code));
        expect(answers.filter((a) => a.success)).toHaveLength(1);
        expect(new Set(answers.filter((a) => !a.success).map((a) => a.message))).toEqual(new Set(['No OTP found for this phone number']));
    });

    test('thirty wrong guesses at once are answered three times, and the right code is then refused', async () => {
        const phone = nextPhone();
        await at(0).sendOTP(phone);
        const code = codeFor(phone);
        const answers = await together(30, (i) => at(i).verifyOTP(phone, wrongFor(code, i + 1)));
        expect(answers.some((a) => a.success)).toBe(false);
        expect(answers.map((a) => a.attemptsLeft).filter((n) => n !== undefined).sort()).toEqual([1, 2]);
        expect(answers.filter((a) => /Maximum/.test(a.message))).toHaveLength(1);
        expect(await at(1).verifyOTP(phone, code)).toMatchObject({ success: false });
    });

    test('a right code among wrong ones wins at most once and never after the third', async () => {
        for (let round = 0; round < 8; round += 1) {
            const phone = nextPhone();
            await at(round).sendOTP(phone);
            const code = codeFor(phone);
            const answers = await together(12, (i) => at(i).verifyOTP(phone, i % 3 === 2 ? code : wrongFor(code, i + 1)));
            const accepted = answers.filter((a) => a.success).length;
            const judged = answers.filter((a) => a.attemptsLeft !== undefined || /Maximum/.test(a.message)).length;
            expect(accepted + answers.filter((a) => /Maximum/.test(a.message)).length).toBe(1);
            expect(judged).toBeLessThanOrEqual(3);
        }
    });

    test('an expired code is refused, and a newer code replaces the older one', async () => {
        const phone = nextPhone();
        await at(0).sendOTP(phone);
        const first = codeFor(phone);
        await db.$executeRaw`UPDATE "SmsCode" SET "expiresAt" = clock_timestamp() - interval '1 millisecond'`;
        expect(await at(1).verifyOTP(phone, first)).toEqual({ success: false, code: 'OTP_EXPIRED', message: 'OTP has expired' });

        await db.$executeRaw`UPDATE "SmsCodeSendLimit" SET "lastSentAt" = "lastSentAt" - interval '31 seconds'`;
        await at(1).sendOTP(phone);
        const second = codeFor(phone);
        if (second !== first) expect(await at(2).verifyOTP(phone, first)).toMatchObject({ success: false, attemptsLeft: 2 });
        expect(await at(0).verifyOTP(phone, second)).toMatchObject({ success: true });
    });

    test('a text that was not sent leaves no code, and a late failure spares a newer code', async () => {
        const phone = nextPhone();
        const failing = Object.create(at(0));
        failing._sendSMS = async (to, message) => {
            texts.push({ phone: to, code: message.match(/\d{6}/)[0] });
            // While this text hangs, the person asks again and that one arrives.
            await db.$executeRaw`UPDATE "SmsCodeSendLimit" SET "lastSentAt" = "lastSentAt" - interval '31 seconds'`;
            if (failing.meanwhile) await failing.meanwhile();
            throw new Error('carrier timed out');
        };
        await expect(failing.sendOTP(phone)).rejects.toThrow('carrier timed out');
        expect(await at(1).verifyOTP(phone, codeFor(phone))).toMatchObject({ success: false, message: 'No OTP found for this phone number' });

        failing.meanwhile = () => at(1).sendOTP(phone);
        await expect(failing.sendOTP(phone)).rejects.toThrow('carrier timed out');
        expect(await at(2).verifyOTP(phone, codeFor(phone))).toMatchObject({ success: true });
    });

    test('no row says whose number it is or what the code was', async () => {
        const phone = nextPhone();
        await at(0).sendOTP(phone);
        const rows = JSON.stringify([
            await db.$queryRaw`SELECT "key", "codeHash" FROM "SmsCode"`,
            await db.$queryRaw`SELECT "key" FROM "SmsCodeSendLimit"`,
        ]);
        expect(rows).toMatch(/[0-9a-f]{64}/);
        expect(rows).not.toContain(phone.slice(4));
        expect(rows).not.toContain(`"${codeFor(phone)}"`);
    });

    test('old rows are deleted and live ones kept', async () => {
        const [old, live] = [nextPhone(), nextPhone()];
        await at(0).sendOTP(old);
        await db.$executeRaw`UPDATE "SmsCode" SET "expiresAt" = clock_timestamp() - interval '1 second'`;
        await db.$executeRaw`UPDATE "SmsCodeSendLimit" SET "windowEndsAt" = clock_timestamp() - interval '61 minutes'`;
        await at(0).sendOTP(live);
        await at(1).cleanUpCodes();
        expect(await db.$queryRaw`SELECT COUNT(*)::int AS n FROM "SmsCode"`).toEqual([{ n: 1 }]);
        expect(await db.$queryRaw`SELECT COUNT(*)::int AS n FROM "SmsCodeSendLimit"`).toEqual([{ n: 1 }]);
        expect(await refusal(at(2).sendOTP(live))).toBe('OTP_RESEND_TOO_SOON');
        expect(await at(2).verifyOTP(live, codeFor(live))).toMatchObject({ success: true });
    });

    test('missing tables are a refusal, not a send from memory', async () => {
        await db.$executeRaw`ALTER TABLE "SmsCode" RENAME TO "SmsCode_away"`;
        try {
            const phone = nextPhone();
            await expect(at(0).sendOTP(phone)).rejects.toMatchObject({ code: 'OTP_STORE_UNAVAILABLE' });
            await expect(at(0).verifyOTP(phone, '123456')).rejects.toMatchObject({ code: 'OTP_STORE_UNAVAILABLE' });
            expect(texts).toEqual([]);
            expect(at(0).otpStore.size).toBe(0);
        } finally {
            await db.$executeRaw`ALTER TABLE "SmsCode_away" RENAME TO "SmsCode"`;
        }
    });

    describe('one number, one account', () => {
        const { claimVerifiedPhone } = require('../services/identity/phoneOwnership');
        const { IdentityService } = require('../services/identity/identity.service');
        const { hashPhone } = require('../services/identity/phoneHash');

        const seedUser = (over = {}) => {
            seq += 1;
            return db.user.create({
                data: {
                    username: `smscode-user-${Date.now()}-${seq}`, email: `smscode-${Date.now()}-${seq}@t.test`, password: 'x',
                    azamanId: `AZM-${String(700000000 + (Date.now() % 100000000) + seq).slice(-9)}`, ...over,
                },
            });
        };
        const find = async (seeker, phone) => (await new IdentityService(db).discoverByPhones(seeker.id, [phone])).map((m) => m.azamanId);
        const phoneOf = (id) => db.user.findUnique({ where: { id }, select: { phoneNumber: true, phoneVerified: true, phoneHash: true } });

        test('a number proved on a new account finds the new account and no longer the old one', async () => {
            const phone = nextPhone();
            const [seeker, before, after] = [await seedUser(), await seedUser(), await seedUser()];
            expect(await claimVerifiedPhone(db, before.id, phone)).toEqual({ movedFrom: [] });
            expect(await find(seeker, phone)).toEqual([before.azamanId]);

            expect(await claimVerifiedPhone(db, after.id, phone)).toEqual({ movedFrom: [before.id] });
            expect(await find(seeker, phone)).toEqual([after.azamanId]);
            expect(await phoneOf(before.id)).toEqual({ phoneNumber: phone, phoneVerified: false, phoneHash: null });
            expect(await claimVerifiedPhone(db, after.id, phone)).toEqual({ movedFrom: [] });
        });

        test('an account verified before hashes were kept also gives the number up, and nobody else is touched', async () => {
            const phone = nextPhone();
            const other = nextPhone();
            const [old, bystander, typed, me] = [
                await seedUser({ phoneNumber: phone, phoneVerified: true }),
                await seedUser({ phoneNumber: other, phoneVerified: true, phoneHash: hashPhone(other) }),
                await seedUser({ phoneNumber: phone }),
                await seedUser(),
            ];
            expect(await claimVerifiedPhone(db, me.id, phone)).toEqual({ movedFrom: [old.id] });
            expect(await phoneOf(bystander.id)).toEqual({ phoneNumber: other, phoneVerified: true, phoneHash: hashPhone(other) });
            expect(await phoneOf(typed.id)).toMatchObject({ phoneNumber: phone, phoneVerified: false });
        });

        test('accounts that prove one number at the same moment leave it on exactly one', async () => {
            for (let round = 0; round < 5; round += 1) {
                const phone = nextPhone();
                const seeker = await seedUser();
                const rivals = [await seedUser(), await seedUser(), await seedUser(), await seedUser()];
                await Promise.all(rivals.map((u, i) => claimVerifiedPhone(clients[i % SERVERS], u.id, phone)));
                expect(await find(seeker, phone)).toHaveLength(1);
                expect(await db.user.count({ where: { phoneNumber: phone, phoneVerified: true } })).toBe(1);
            }
        });

        test('something that is not a number changes nobody', async () => {
            const me = await seedUser();
            await expect(claimVerifiedPhone(db, me.id, 'not a number')).rejects.toThrow('not a phone number');
        });
    });
});
