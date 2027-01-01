/**
 * POST /api/security/phone/send-otp and /verify-otp: what the person is told,
 * and what is written, when texts or the store are not there. The SMS service
 * is the real one; the database is a stand-in. The races are proved on real
 * PostgreSQL in sms-code-store.pg.test.js.
 */
jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../utils/firebaseService', () => ({ sendPushNotification: jest.fn(async () => true) }));
jest.mock('../middleware/authMiddleware.js', () => ({
    protect: (req, _res, next) => { req.user = { id: 1 }; next(); },
    adminOnly: (_req, _res, next) => next(),
}));

const express = require('express');
const request = require('supertest');
const logger = require('../src/config/logger');
const SMSService = require('../services/smsService');
const { hashPhone } = require('../services/identity/phoneHash');
const { listProviders } = require('../src/observability/providers');

const PHONE = '+233900123456';
const ENV = ['NODE_ENV', 'REDIS_URL', 'SMS_PROVIDER', 'OTP_HASH_SECRET', 'ARKESEL_API_KEY', 'ARKESEL_SENDER_ID', 'SMS_FORCE_LIVE',
    'SMS_CODES_PER_ACCOUNT_DAILY', 'SMS_CODES_PER_NUMBER_DAILY', 'SMS_CODES_PER_ADDRESS_DAILY', 'SMS_CODES_DAILY_CAP', 'SMS_CODE_COUNTRIES'];
const saved = {};
const READY = {
    NODE_ENV: 'production', SMS_PROVIDER: 'arkesel', OTP_HASH_SECRET: 'test-only-otp-digest-secret-32chars',
    ARKESEL_API_KEY: 'test-only-key-never-sent-anywhere', ARKESEL_SENDER_ID: 'AZAMAN',
};

beforeEach(() => {
    ENV.forEach((k) => { saved[k] = process.env[k]; delete process.env[k]; });
    jest.clearAllMocks();
});
afterEach(() => ENV.forEach((k) => { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }));

function setup({ env = {}, users = [{ id: 1 }], failSave = false, database = true } = {}) {
    Object.assign(process.env, env);
    const sql = [];
    const notices = [];
    const run = (strings) => { sql.push(strings.join('?')); return Promise.resolve(1); };
    const prisma = {
        $executeRaw: run,
        $queryRaw: jest.fn(async (strings) => { sql.push(strings.join('?')); return [{ ended: true, left: 3 }]; }),
        $queryRawUnsafe: async () => [{ locked: 1 }],
        $transaction: async (fn) => { if (failSave) throw Object.assign(new Error('gone'), { code: 'P1001' }); return fn(prisma); },
        user: {
            findUnique: async ({ where }) => users.find((u) => u.id === where.id) || null,
            findMany: async ({ where }) => users.filter((u) => u.id !== where.id.not
                && where.OR.some((c) => Object.entries(c).every(([k, v]) => u[k] === v))),
            updateMany: async ({ where, data }) => users.filter((u) => where.id.in.includes(u.id)).forEach((u) => Object.assign(u, data)),
            update: async ({ where, data }) => Object.assign(users.find((u) => u.id === where.id), data),
        },
        vouchRecord: { findMany: async () => [], updateMany: async () => ({ count: 0 }) },
        notification: { create: async ({ data }) => { notices.push(data); return { id: 'n', ...data }; } },
    };
    const smsService = new SMSService({ prisma: database ? prisma : null });
    const texts = [];
    if (env.NODE_ENV === 'production' && env.SMS_PROVIDER) {
        smsService._sendSMS = async (to, body) => { texts.push({ to, body }); return { success: true, provider: 'moolre', messageId: 'abcdef12-3456-4789-9876-abcdef123456', status: 'sent' }; };
    }
    const app = express();
    app.use(express.json());
    app.set('prisma', prisma);
    app.set('smsService', smsService);
    app.use('/api/security', require('../routes/securityRoutes'));
    const send = (phoneNumber = PHONE) => request(app).post('/api/security/phone/send-otp').send({ phoneNumber });
    const verify = (code, phoneNumber = PHONE) => request(app).post('/api/security/phone/verify-otp').send({ phoneNumber, code });
    return { send, verify, sql, notices, users, texts, smsService, prisma };
}

describe('a server that cannot text codes says so, every time it is asked', () => {
    test.each([
        ['no provider', { NODE_ENV: 'production', OTP_HASH_SECRET: READY.OTP_HASH_SECRET }, 'SMS_PROVIDER_MISCONFIGURED'],
        ['a provider with no key', { ...READY, ARKESEL_API_KEY: '' }, 'SMS_PROVIDER_MISCONFIGURED'],
        ['a provider that is not built', { ...READY, SMS_PROVIDER: 'twilio' }, 'SMS_PROVIDER_UNSUPPORTED'],
        ['no secret for the codes', { ...READY, OTP_HASH_SECRET: '' }, 'OTP_HASH_SECRET_MISSING'],
        ['a Redis address that cannot be used', { ...READY, REDIS_URL: 'redis://127.0.0.1:1' }, 'OTP_STORE_UNAVAILABLE'],
    ])('%s', async (_name, env, code) => {
        const { send, sql, texts } = setup({ env });
        // The second answer used to be "wait before requesting another code".
        for (let i = 0; i < 2; i += 1) {
            const res = await send();
            expect(res.status).toBe(503);
            expect(res.body).toEqual({ success: false, code, message: expect.stringContaining('We cannot text codes right now') });
        }
        expect(sql).toEqual([]);
        expect(texts).toEqual([]);
    });

    test('and without a database there is still no memory store', async () => {
        const { send, smsService } = setup({ env: READY, database: false });
        expect((await send()).body.code).toBe('OTP_STORE_UNAVAILABLE');
        expect(smsService.otpStore.size).toBe(0);
    });
});

test('with a provider and no Redis the code is kept in PostgreSQL and texted', async () => {
    const { send, sql, texts } = setup({ env: READY });
    const res = await send();
    expect(res.status).toBe(200);
    expect(res.body).not.toHaveProperty('testOtp');
    expect(res.body.supportRef).toBe('abcdef123456');
    expect(sql.map((s) => s.match(/INTO "(\w+)"/)[1])).toEqual([
        'SmsCodeSendLimit', 'SmsCodeSendLimit', 'SmsCodeSendLimit', 'SmsCodeSendLimit', // the day's: account, number, address, platform
        'SmsCodeSendLimit', // the number's gap and hour
        'SmsCode',
    ]);
    expect(texts).toHaveLength(1);
    const code = texts[0].body.match(/\d{6}/)[0];
    const logged = JSON.stringify([logger.info, logger.warn, logger.error].map((l) => l.mock.calls));
    expect(logged).not.toContain(code);
    expect(logged).not.toContain(PHONE.slice(1));
});

test('a database that fails while a code is checked is not called a wrong code', async () => {
    const { verify, prisma, users } = setup({ env: READY });
    prisma.$queryRaw.mockRejectedValue(new Error('connection lost'));
    const res = await verify('123456');
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ success: false, code: 'OTP_STORE_UNAVAILABLE' });
    expect(users[0].phoneVerified).toBeUndefined();
});

test('a right code whose number could not be saved asks for a new code', async () => {
    const { verify, users } = setup({ env: READY, failSave: true });
    const res = await verify('123456');
    expect(res.status).toBe(500);
    expect(res.body).toMatchObject({ code: 'PHONE_NOT_SAVED', message: expect.stringContaining('Ask for a new code') });
    expect(users[0].phoneVerified).toBeUndefined();
});

test('the account that held the number loses it and is told', async () => {
    const before = { id: 2, phoneNumber: PHONE, phoneVerified: true, phoneHash: hashPhone(PHONE) };
    const { verify, users, notices } = setup({ env: READY, users: [{ id: 1 }, before] });
    const res = await verify('123456');
    expect(res.status).toBe(200);
    expect(res.body.phoneNumber).toBe(PHONE);
    expect(users).toEqual([
        { id: 1, phoneNumber: PHONE, phoneVerified: true, phoneHash: hashPhone(PHONE) },
        { id: 2, phoneNumber: PHONE, phoneVerified: false, phoneHash: null },
    ]);
    await new Promise((resolve) => { setTimeout(resolve, 50); });
    expect(notices).toMatchObject([{ userId: 2, category: 'SECURITY_ACCOUNT', title: 'Phone number removed' }]);
    // The other account is not named, and neither is the number.
    expect(JSON.stringify(notices)).not.toContain(PHONE.slice(4));
});

test.each([
    [[{ ended: false, left: 2 }], { code: 'OTP_WRONG', attemptsLeft: 2 }],
    [[{ ended: true, left: 0 }], { code: 'OTP_LOCKED' }],
])('a refused code says why: %j', async (rows, expected) => {
    const { verify, prisma, users } = setup({ env: READY });
    prisma.$queryRaw.mockResolvedValue(rows);
    const res = await verify('123456');
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ success: false, message: expect.any(String), ...expected });
    expect(users[0].phoneVerified).toBeUndefined();
});

test('two spellings of one number share one set of texts', async () => {
    const { send, verify, users } = setup({ env: { NODE_ENV: 'development', SMS_PROVIDER: 'mock' } });
    const sent = await send('+2330900123456');
    expect(sent.status).toBe(200);
    expect((await send(PHONE)).body.code).toBe('OTP_RESEND_TOO_SOON');
    expect((await verify(sent.body.testOtp, PHONE)).status).toBe(200);
    expect(users[0].phoneNumber).toBe(PHONE);
});

test('the System page names the missing secret instead of calling SMS ready', async () => {
    const { smsService } = setup({ env: { ...READY, OTP_HASH_SECRET: '' } });
    const { items } = await listProviders({ smsService });
    expect(items.find((i) => i.key === 'sms')).toMatchObject({ configured: false, reason: expect.stringContaining('OTP_HASH_SECRET') });
});

describe('texts cost money, so asking for them is limited', () => {
    const DEV = { NODE_ENV: 'test' };

    test('a number abroad is refused before anything is counted or sent', async () => {
        const { send, sql, texts } = setup({ env: READY });
        const res = await send('+447911123456');
        expect(res.status).toBe(400);
        expect(res.body).toEqual({ success: false, code: 'PHONE_COUNTRY_UNSUPPORTED', message: expect.stringContaining('Ghana numbers') });
        expect(sql).toEqual([]);
        expect(texts).toEqual([]);
    });

    test('another country can be opened', async () => {
        const { send, texts } = setup({ env: { ...READY, SMS_CODE_COUNTRIES: '233, +234' } });
        expect((await send('+2348031234567')).status).toBe(200);
        const refused = await send('+447911123456');
        expect(refused.body.message).toBe('We cannot text numbers in that country yet.');
        expect(texts).toHaveLength(1);
    });

    test('one account cannot walk through many numbers', async () => {
        const { send } = setup({ env: { ...DEV, SMS_CODES_PER_ACCOUNT_DAILY: '3' } });
        const answers = [];
        for (let i = 0; i < 5; i += 1) answers.push(await send(`+23390012345${i}`));
        expect(answers.map((a) => a.status)).toEqual([200, 200, 200, 429, 429]);
        expect(answers[4].body).toEqual({ success: false, code: 'OTP_ACCOUNT_LIMIT_EXCEEDED', message: expect.stringContaining('tomorrow') });
    });

    test('one number cannot be flooded from many accounts, and the refusal is logged without the number', async () => {
        const { send, smsService } = setup({ env: { ...DEV, SMS_CODES_PER_NUMBER_DAILY: '2' } });
        await smsService.allowCodeText({ userId: 7, phoneNumber: PHONE });
        await smsService.allowCodeText({ userId: 8, phoneNumber: PHONE });
        const res = await send();
        expect(res.status).toBe(429);
        expect(res.body).toEqual({ success: false, code: 'OTP_NUMBER_LIMIT_EXCEEDED', message: expect.stringContaining('tomorrow') });
        expect(logger.warn).toHaveBeenCalledWith(expect.objectContaining({ ceiling: 'number', cap: 2 }), expect.stringContaining('daily ceiling'));
        expect(JSON.stringify(logger.warn.mock.calls)).not.toContain(PHONE);
    });

    test('one address cannot use many accounts and numbers', async () => {
        const { send } = setup({ env: { ...DEV, SMS_CODES_PER_ADDRESS_DAILY: '2' } });
        await send('+233900123451');
        await send('+233900123452');
        const res = await send('+233900123453');
        expect(res.status).toBe(429);
        expect(res.body).toEqual({ success: false, code: 'OTP_ADDRESS_LIMIT_EXCEEDED', message: expect.stringContaining('network') });
    });

    test('someone refused by a narrow ceiling does not use up a wider one', async () => {
        const { smsService } = setup({ env: { ...DEV, SMS_CODES_PER_ACCOUNT_DAILY: '1', SMS_CODES_DAILY_CAP: '2' } });
        const ask = (userId, n) => smsService.allowCodeText({ userId, phoneNumber: `+23390012340${n}`, ipAddress: '203.0.113.9' })
            .then(() => 'SENT', (err) => err.code);
        expect(await ask(1, 1)).toBe('SENT');
        for (let i = 0; i < 5; i += 1) expect(await ask(1, 2)).toBe('OTP_ACCOUNT_LIMIT_EXCEEDED');
        expect(await ask(2, 3)).toBe('SENT');
        expect(await ask(3, 4)).toBe('SMS_DAILY_CAP_REACHED');
    });

    test('a number already proved on this account is not texted again', async () => {
        const proved = { id: 1, phoneNumber: PHONE, phoneVerified: true, phoneHash: hashPhone(PHONE) };
        const { send, sql, texts } = setup({ env: READY, users: [proved] });
        const res = await send();
        expect(res.status).toBe(409);
        expect(res.body).toEqual({ success: false, code: 'PHONE_ALREADY_VERIFIED', message: 'This number is already confirmed on your account.' });
        expect([sql, texts]).toEqual([[], []]);
        // A different number, or one that was typed but never proved, still is.
        expect((await send('+233900123457')).status).toBe(200);
        Object.assign(proved, { phoneVerified: false });
        expect((await send()).status).toBe(200);
    });

    test('the ceilings are counted in PostgreSQL even where the codes live in Redis', async () => {
        const { smsService, sql } = setup({ env: READY });
        smsService._codeStore = null;
        smsService._redisClient = { eval: jest.fn(async () => [1, 'RESERVED', '1']) };
        await smsService.allowCodeText({ userId: 1, phoneNumber: PHONE, ipAddress: '203.0.113.9' });
        expect(sql).toHaveLength(4);
        expect(smsService._redisClient.eval).not.toHaveBeenCalled();
        await smsService._enforceSendThrottle(PHONE);
        expect(smsService._redisClient.eval).toHaveBeenCalledTimes(1);
    });

    test('the whole server stops at its cap, says so plainly and logs it for the team', async () => {
        const { send } = setup({ env: { ...DEV, SMS_CODES_DAILY_CAP: '2' } });
        await send('+233900123451');
        await send('+233900123452');
        const res = await send('+233900123453');
        expect(res.status).toBe(503);
        expect(res.body).toEqual({ success: false, code: 'SMS_DAILY_CAP_REACHED', message: expect.stringContaining('We cannot text codes right now') });
        expect(logger.error).toHaveBeenCalledWith({ cap: 2 }, expect.stringContaining('daily cap'));
    });

    test('a cap that is not a number keeps the default, and 0 turns codes off', async () => {
        const typo = setup({ env: { ...DEV, SMS_CODES_PER_ACCOUNT_DAILY: 'ten' } });
        expect((await typo.send()).status).toBe(200);
        const off = setup({ env: { ...DEV, SMS_CODES_PER_ACCOUNT_DAILY: '10', SMS_CODES_DAILY_CAP: '0' } });
        expect((await off.send()).status).toBe(503);
    });
});

describe('one pending phone change per signed-in member', () => {
    const next = '+233900123457';
    const env = { NODE_ENV: 'test', SMS_PROVIDER: 'mock' };

    test('correcting the number retires the old destination even when the digits repeat', async () => {
        const { send, verify, users, smsService } = setup({ env });
        smsService._generateOTP = () => '123456';
        expect((await send()).status).toBe(200);
        expect((await send(next)).status).toBe(200);
        expect((await verify('123456')).status).toBe(400);
        expect(users[0].phoneVerified).toBeUndefined();
        expect((await verify('123456', next)).status).toBe(200);
        expect(users[0].phoneNumber).toBe(next);
        expect((await verify('123456', next)).status).toBe(400);
    });

    test('only the requesting account can spend a code, even on a shared phone', async () => {
        const { send, verify, smsService } = setup({ env });
        const code = (await send()).body.testOtp;
        expect(code).toMatch(/^\d{6}$/);
        for (let i = 0; i < 4; i++) {
            expect(await smsService.verifyOTP(PHONE, code, { userId: 2 })).toMatchObject({ success: false, code: 'OTP_NOT_FOUND' });
        }
        expect(await smsService.verifyOTP(PHONE, code)).toMatchObject({ success: false });
        expect((await verify(code)).status).toBe(200);
    });

    test.each(['postgres', 'redis'])('%s reads the same private account slot after correction', async (store) => {
        const { smsService } = setup({ env });
        const writes = [];
        const checks = [];
        if (store === 'postgres') {
            smsService._codeStore = {
                reserveSend: async () => [1, 'RESERVED', 0],
                put: async (key, item) => writes.push([key, item.codeHash]),
                check: async (key, hash) => { checks.push([key, hash]); return [0, 'NOTFOUND', 0]; },
            };
        } else {
            smsService._redisClient = {
                set: async (key, json) => writes.push([key, JSON.parse(json).codeHash]),
                eval: async (_, count, key, hash) => {
                    if (count === 2) return [1, 'RESERVED', 0];
                    checks.push([key, hash]);
                    return [0, 'NOTFOUND', 0];
                },
            };
        }
        smsService._generateOTP = () => '123456';
        for (const [phone, userId] of [[PHONE, 1], [next, 1], [next, 2]]) {
            await smsService.sendOTP(phone, 6, 5, { userId });
            await smsService.verifyOTP(phone, '123456', { userId });
        }
        expect(writes).toHaveLength(3);
        expect(checks).toEqual(writes);
        expect(writes[0][0]).toBe(writes[1][0]);
        expect(writes[0][1]).not.toBe(writes[1][1]);
        expect(writes[1][0]).not.toBe(writes[2][0]);
        expect(JSON.stringify(writes)).not.toContain(PHONE);
        expect(smsService.otpStore.size).toBe(0);
    });

    test('a late refusal for the old number leaves the corrected request usable', async () => {
        const { send, verify, smsService } = setup({ env });
        let entered;
        const started = new Promise(resolve => { entered = resolve; });
        let refuse;
        const failed = new Promise(resolve => { refuse = resolve; });
        jest.spyOn(smsService, 'sendSMS').mockImplementationOnce(() => {
            entered();
            return failed;
        });
        const earlier = send().then(r => r);
        await started;
        const accepted = await send(next);
        refuse({ success: false });
        expect((await earlier).status).toBe(502);
        expect(accepted.status).toBe(200);
        expect((await verify(accepted.body.testOtp, next)).status).toBe(200);
    });
});
