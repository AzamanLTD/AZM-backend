/**
 * Fail-closed proof for an unreachable durable store, isolated in its own file:
 * this case re-registers modules, which would otherwise leak into sibling tests.
 */
const previousUrl = process.env.REDIS_URL;

test('a broken Redis URL refuses the PIN instead of counting in memory', async () => {
    process.env.REDIS_URL = 'redis://127.0.0.1:6390'; // nothing listening
    process.env.NODE_ENV = 'production';
    jest.resetModules();
    const SMSService = require('../services/smsService');
    const { AppUnlockService } = require('../services/appUnlockService');
    const svc = new AppUnlockService({
        smsService: new SMSService(),
        prisma: { user: {} },
    });
    const pinHash = await require('bcryptjs').hash('4826', 4);
    const result = await svc.verifyPin({ id: 908, pinHash }, '4826');
    expect(result).toEqual({ ok: false, code: 'APP_UNLOCK_STATE_UNAVAILABLE', status: 503 });
    process.env.REDIS_URL = previousUrl;
    process.env.NODE_ENV = 'test';
}, 20000);
