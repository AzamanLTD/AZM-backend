// __tests__/app-unlock-contract.test.js
// =============================================================================
// Member app unlock — server-managed factors.
//
// The failure modes this pins down are the ones that would make a privacy lock
// decorative or dangerous:
//   * a correct PIN must not mint a session;
//   * parallel wrong PINs must not exceed the attempt budget;
//   * unlocking must never rewrite TOTP enrolment or phone identity;
//   * a texted code must neither be sent nor accepted, a phone-verification OTP
//     included, and capabilities must never offer one.
// =============================================================================

process.env.NODE_ENV = process.env.NODE_ENV || 'test';

const speakeasy = require('speakeasy');
const bcrypt = require('bcryptjs');
const { AppUnlockService } = require('../services/appUnlockService');

jest.mock('../src/config/logger', () => ({
  info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(),
}));
const logger = require('../src/config/logger');

const PHONE = '+233241234567';

function makeUser(overrides = {}) {
  return {
    // User.id is an Int in the real schema; the WP-F claim is keyed by it.
    id: 1,
    phoneNumber: PHONE,
    phoneVerified: true,
    pinHash: null,
    isTwoFactorEnabled: false,
    twoFactorSecret: null,
    ...overrides,
  };
}

function makePrisma(user) {
  // WP-D: the TOTP replay claim is a DURABLE table now, so the stub has to
  // model it — including the unique (userId, step) constraint that decides
  // "exactly one winner". Without this the service correctly refuses with
  // APP_UNLOCK_STATE_UNAVAILABLE, which is a different test.
  const claims = new Set();
  const claimKey = (userId, step) => `${userId}:${step}`;
  return {
    totpStepClaim: {
      create: async ({ data }) => {
        const key = claimKey(data.userId, data.step);
        if (claims.has(key)) {
          const err = new Error('Unique constraint failed on the fields: (`userId`,`step`)');
          err.code = 'P2002';
          throw err;
        }
        claims.add(key);
        return { id: key, createdAt: new Date(), ...data };
      },
      deleteMany: async () => ({ count: 0 }),
      count: async () => claims.size,
    },
    user: {
      findUnique: jest.fn(async () => user),
      update: jest.fn(async ({ data }) => ({ ...user, ...data })),
      updateMany: jest.fn(async ({ where, data }) => {
        if ('pinHash' in where && where.pinHash !== (user.pinHash ?? null)) return { count: 0 };
        Object.assign(user, data);
        return { count: 1 };
      }),
    },
  };
}

/** A real SMS service in development/mock mode: delivery is simulated. */
function freshSms(env = {}) {
  jest.resetModules();
  const saved = { ...process.env };
  Object.assign(process.env, { NODE_ENV: 'development', SMS_PROVIDER: 'mock' }, env);
  const SMSService = require('../services/smsService');
  const svc = new SMSService();
  process.env = saved;
  return svc;
}

function build(userOverrides = {}, sms) {
  const user = makeUser(userOverrides);
  const prisma = makePrisma(user);
  const smsService = sms || freshSms();
  const service = new AppUnlockService({ prisma, smsService });
  return { user, prisma, smsService, service };
}

// THIS SUITE RUNS IN-MEMORY BY DESIGN.
//
// CI exports REDIS_URL globally, which would silently switch these cases onto
// shared Redis state: attempt counters, replay claims and throttle reservations
// would then leak between cases and one test would spend another's budget. The
// shared-store behaviour is proved by app-unlock-redis.integration.test.js,
// which owns that concern and runs only when REDIS_URL is present. This file
// proves the decision logic, so it pins itself to the in-process store.
delete process.env.REDIS_URL;

beforeEach(() => {
  jest.clearAllMocks();
  AppUnlockService._resetMemoryState();
});

// ---------------------------------------------------------------------- PIN
describe('PIN unlock', () => {
  test('the correct PIN is accepted', async () => {
    const pinHash = await bcrypt.hash('4321', 10);
    const { service, user, prisma } = build({ pinHash });
    const verdict = await service.verifyPin(user, '4321');
    expect(verdict).toMatchObject({ ok: true, code: 'PIN_OK', status: 200 });
    // A correct unlock writes nothing: no session, no token, no DB mutation.
    expect(prisma.user.updateMany).not.toHaveBeenCalled();
  });

  test('a wrong PIN is refused and reports what is left', async () => {
    const pinHash = await bcrypt.hash('4321', 10);
    const { service, user } = build({ pinHash });
    const verdict = await service.verifyPin(user, '0000');
    expect(verdict.ok).toBe(false);
    expect(verdict.code).toBe('PIN_INVALID');
    expect(verdict.attemptsLeft).toBe(4);
  });

  test('a missing PIN in the request is refused', async () => {
    const pinHash = await bcrypt.hash('4321', 10);
    const { service, user } = build({ pinHash });
    await expect(service.verifyPin(user, undefined)).resolves.toMatchObject({ ok: false, code: 'PIN_REQUIRED' });
    await expect(service.verifyPin(user, '')).resolves.toMatchObject({ ok: false, code: 'PIN_REQUIRED' });
  });

  test('an account with no PIN configured is refused', async () => {
    const { service, user } = build({ pinHash: null });
    await expect(service.verifyPin(user, '4321')).resolves.toMatchObject({ ok: false, code: 'PIN_NOT_CONFIGURED' });
  });

  test('the attempt budget locks the account', async () => {
    const pinHash = await bcrypt.hash('4321', 10);
    const { service, user } = build({ pinHash });
    const results = [];
    for (let i = 0; i < 6; i += 1) results.push(await service.verifyPin(user, '9999'));
    expect(results[4].code).toBe('PIN_LOCKED');
    expect(results[5].code).toBe('PIN_LOCKED');
    // Even the correct PIN is refused while the budget is exhausted.
    await expect(service.verifyPin(user, '4321')).resolves.toMatchObject({ ok: false, code: 'PIN_LOCKED' });
  });

  test('parallel wrong PINs cannot exceed the budget', async () => {
    const pinHash = await bcrypt.hash('4321', 10);
    const { service, user } = build({ pinHash });
    const attempts = await Promise.all(
      Array.from({ length: 12 }, () => service.verifyPin(user, '9999')),
    );
    const counted = attempts.filter((a) => a.code === 'PIN_INVALID').length;
    expect(counted).toBeLessThanOrEqual(5);
    expect(attempts.every((a) => a.ok === false)).toBe(true);
  });

  test('changing an existing PIN requires the current PIN', async () => {
    const pinHash = await bcrypt.hash('4321', 10);
    const { service, user, prisma } = build({ pinHash });
    const refused = await service.setPin(user, { newPin: '87654321' });
    expect(refused.ok).toBe(false);
    expect(prisma.user.updateMany).not.toHaveBeenCalled();

    const accepted = await service.setPin(user, { newPin: '8765', currentPin: '4321' });
    expect(accepted.ok).toBe(true);
    expect(prisma.user.updateMany).toHaveBeenCalledTimes(1);
  });

  test('setting a first PIN needs no proof', async () => {
    const { service, user, prisma } = build({ pinHash: null });
    const res = await service.setPin(user, { newPin: '1234' });
    expect(res.ok).toBe(true);
    expect(prisma.user.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ pinHash: expect.any(String) }) }),
    );
  });

  test('removal requires fresh proof and clears only that user', async () => {
    const pinHash = await bcrypt.hash('4321', 10);
    const { service, user, prisma } = build({ pinHash });

    await expect(service.removePin(user, {})).resolves.toMatchObject({ ok: false, code: 'PROOF_REQUIRED' });
    expect(prisma.user.updateMany).not.toHaveBeenCalled();

    const wrong = await service.removePin(user, { currentPin: '0000' });
    expect(wrong.ok).toBe(false);
    expect(prisma.user.updateMany).not.toHaveBeenCalled();

    const ok = await service.removePin(user, { currentPin: '4321' });
    expect(ok.ok).toBe(true);
    expect(prisma.user.update).toHaveBeenCalledWith({ where: { id: 1 }, data: { pinHash: null } });
  });

  test('removal of a non-existent PIN is refused rather than reported as success', async () => {
    const { service, user } = build({ pinHash: null });
    await expect(service.removePin(user, { currentPin: '4321' }))
      .resolves.toMatchObject({ ok: false, code: 'PIN_NOT_CONFIGURED' });
  });
});

// --------------------------------------------------------------------- TOTP
describe('authenticator unlock', () => {
  const secret = speakeasy.generateSecret({ length: 20 }).base32;
  const validCode = () => speakeasy.totp({ secret, encoding: 'base32' });

  test('an enrolled authenticator unlocks with a valid code', async () => {
    const { service, user, prisma } = build({ isTwoFactorEnabled: true, twoFactorSecret: secret });
    const verdict = await service.verifyTotp(user, validCode());
    expect(verdict).toMatchObject({ ok: true, code: 'TOTP_OK' });
    // Unlocking must never touch enrolment state.
    expect(prisma.user.updateMany).not.toHaveBeenCalled();
  });

  test('a disabled authenticator is refused', async () => {
    const { service, user } = build({ isTwoFactorEnabled: false, twoFactorSecret: secret });
    await expect(service.verifyTotp(user, validCode())).resolves.toMatchObject({ ok: false, code: 'TOTP_NOT_CONFIGURED' });
  });

  test('a secret without enrolment is refused', async () => {
    const { service, user } = build({ isTwoFactorEnabled: true, twoFactorSecret: null });
    await expect(service.verifyTotp(user, validCode())).resolves.toMatchObject({ ok: false, code: 'TOTP_NOT_CONFIGURED' });
  });

  test('an invalid code is refused', async () => {
    const { service, user } = build({ isTwoFactorEnabled: true, twoFactorSecret: secret });
    await expect(service.verifyTotp(user, '000000')).resolves.toMatchObject({ ok: false, code: 'TOTP_INVALID' });
  });

  test('a replayed code is refused', async () => {
    const { service, user } = build({ isTwoFactorEnabled: true, twoFactorSecret: secret });
    const code = validCode();
    await expect(service.verifyTotp(user, code)).resolves.toMatchObject({ ok: true });
    await expect(service.verifyTotp(user, code)).resolves.toMatchObject({ ok: false, code: 'TOTP_REPLAYED' });
  });
});

// ---------------------------------------------------------------------- SMS
describe('authenticator attempt reservation', () => {
    test('concurrent invalid codes only buy as many verification passes as the budget', async () => {
        const secret = speakeasy.generateSecret({ length: 20 }).base32;
        const user = { id: 903, isTwoFactorEnabled: true, twoFactorSecret: secret };
        const { service } = build();
        const spy = jest.spyOn(speakeasy.totp, 'verify');

        // Budget is 5; nine parallel wrong codes must not all reach the
        // verifier. A check-then-increment path would let every one through.
        await Promise.all(Array.from({ length: 9 }, () => service.verifyTotp(user, '000000')));

        expect(spy.mock.calls.length).toBeLessThanOrEqual(5);
        spy.mockRestore();
    });
});

// Installed apps can still ask for a texted code. Azaman no longer sends one
// (owner, 24 Dec 2026), and says so in the code those apps have words for.
describe('a texted code cannot unlock the app', () => {
  const express = require('express');
  const request = require('supertest');
  const setup = () => {
    const { user, prisma, smsService } = build({ pinHash: 'unused' });
    const texts = jest.spyOn(smsService, 'sendSMS');
    const app = express();
    app.use(express.json());
    app.set('prisma', prisma);
    app.set('smsService', smsService);
    app.use((req, _res, next) => { req.user = { id: user.id }; next(); });
    const controller = require('../controllers/appUnlockController');
    app.post('/sms/send', controller.refuseSmsUnlock);
    app.post('/sms/verify', controller.refuseSmsUnlock);
    return { app, prisma, smsService, texts };
  };
  const refusal = {
    success: false,
    code: 'SMS_SERVICE_UNAVAILABLE',
    message: 'Azaman no longer texts codes to unlock the app. Use your PIN.',
  };

  test('asking for one is refused, and nothing is texted, read or written', async () => {
    const { app, prisma, smsService, texts } = setup();
    const res = await request(app).post('/sms/send').send({});
    expect([res.status, res.body]).toEqual([410, refusal]);
    expect(texts).not.toHaveBeenCalled();
    expect(smsService.otpStore.size).toBe(0);
    expect(prisma.user.findUnique).not.toHaveBeenCalled();
  });

  test('handing one in is refused, a phone-verification code included', async () => {
    const { app, prisma, smsService, texts } = setup();
    texts.mockResolvedValue({ success: true, mocked: true });
    const { otp } = await smsService.sendOTP(PHONE, 6, 5);
    expect(otp).toMatch(/^\d{6}$/);
    const res = await request(app).post('/sms/verify').send({ challengeId: otp, code: otp });
    expect([res.status, res.body]).toEqual([410, refusal]);
    expect(prisma.user.updateMany).not.toHaveBeenCalled();
    // The code still does the one thing it was sent for.
    await expect(smsService.verifyOTP(PHONE, otp)).resolves.toMatchObject({ success: true });
  });

  test('both routes are mounted on the refusal', () => {
    const { refuseSmsUnlock } = require('../controllers/appUnlockController');
    const mounted = require('../routes/securityRoutes').stack
      .filter((layer) => /^\/app-unlock\/sms\//.test(layer.route?.path || ''))
      .map(({ route }) => [route.path, route.stack.at(-1).handle === refuseSmsUnlock]);
    expect(mounted).toEqual([['/app-unlock/sms/send', true], ['/app-unlock/sms/verify', true]]);
  });
});

// ------------------------------------------------------------- capabilities
describe('capabilities', () => {
  test('reflects persisted state without exposing secrets', async () => {
    const pinHash = await bcrypt.hash('4321', 10);
    const secret = speakeasy.generateSecret({ length: 20 }).base32;
    const { service, user, prisma } = build({ pinHash, isTwoFactorEnabled: true, twoFactorSecret: secret });
    const caps = await service.capabilities(user);

    expect(caps).toMatchObject({
      pinConfigured: true,
      authenticatorConfigured: true,
      phoneVerified: true,
    });
    const dump = JSON.stringify(caps);
    expect(dump).not.toContain(pinHash);
    expect(dump).not.toContain(secret);
    expect(dump).not.toContain(PHONE);
    // Read-only: no writes.
    expect(prisma.user.updateMany).not.toHaveBeenCalled();
  });

  test('a secret without verified enrolment is not "configured"', async () => {
    const secret = speakeasy.generateSecret({ length: 20 }).base32;
    const { service, user } = build({ isTwoFactorEnabled: false, twoFactorSecret: secret });
    const caps = await service.capabilities(user);
    expect(caps.authenticatorConfigured).toBe(false);
  });

  test('a texted code is never offered, even where texts can really be sent', async () => {
    const { service, user, smsService } = build();
    jest.spyOn(smsService, 'unlockDeliverability').mockReturnValue({ available: true, reason: null });
    const caps = await service.capabilities(user);
    expect(caps.smsUnlockAvailable).toBe(false);
    expect(caps.smsUnavailableReason).toBe('SMS_SERVICE_UNAVAILABLE');
  });

  test('an unverified phone makes SMS unavailable', async () => {
    const { service, user } = build({ phoneVerified: false });
    const caps = await service.capabilities(user);
    expect(caps.smsUnlockAvailable).toBe(false);
    expect(caps.phoneVerified).toBe(false);
  });
});
