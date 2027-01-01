jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/accountDeletion/freeze', () => ({ deletionFreeze: async () => null }));

const jwt = require('jsonwebtoken');
const { optionalAuth } = require('../middleware/optionalAuth');
const { protect } = require('../middleware/authMiddleware');
const { createSocketAuthMiddleware } = require('../src/sockets/socketAuth');

const token = jwt.sign({ id: 7, role: 'USER', tokenVersion: 0 }, process.env.JWT_SECRET);
const db = onboardingStep => ({ user: { findUnique: jest.fn(async () => ({ tokenVersion: 0, onboardingStep })) } });
async function request(method, originalUrl, step = -1) {
    const prisma = db(step);
    const req = { headers: { authorization: 'Bearer ' + token }, app: { get: () => prisma }, method, originalUrl };
    const res = { status(n) { this.statusCode = n; return this; }, json(body) { this.body = body; } };
    const next = jest.fn();
    await protect(req, res, next);
    expect(prisma.user.findUnique.mock.calls[0][0].select.onboardingStep).toBe(true);
    return { res, next };
}

test.each([
    ['GET', '/api/auth/me/7'], ['GET', '/api/users/onboarding?from=login'], ['PUT', '/api/users/handle'],
    ['POST', '/api/security/phone/send-otp'], ['POST', '/api/security/phone/verify-otp'],
    ['POST', '/api/saved-momo/lookup'], ['POST', '/api/users/onboarding/complete'],
    ['POST', '/api/support/27/messages'], ['POST', '/api/auth/logout'],
])('pending registration permits %s %s', async (method, path) => {
    const { next } = await request(method, path);
    expect(next).toHaveBeenCalledTimes(1);
});

test.each([
    ['GET', '/api/users/balance'], ['PUT', '/api/users/profile'], ['POST', '/api/messages'],
    ['POST', '/api/saved-momo'], ['POST', '/api/users/onboarding/complete/more'],
])('pending registration blocks %s %s', async (method, path) => {
    const { res, next } = await request(method, path);
    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(403);
    expect(res.body.code).toBe('IDENTITY_REQUIRED');
});

test.each([-1, 0, 3])('public endpoints treat pending sign-in as anonymous (step %i)', async step => {
    const prisma = db(step);
    const req = { headers: { authorization: 'Bearer ' + token }, app: { get: () => prisma } };
    const next = jest.fn();
    await optionalAuth(req, {}, next);
    expect(next).toHaveBeenCalledTimes(1);
    expect(prisma.user.findUnique.mock.calls[0][0].select.onboardingStep).toBe(true);
    expect(req.user).toEqual(step === -1 ? undefined : { id: 7 });
});

test('the same session gains access after setup and old members retain access', async () => {
    for (const step of [-1, 3, 0, 1, 2]) {
        const { next } = await request('GET', '/api/users/balance', step);
        expect(next).toHaveBeenCalledTimes(step === -1 ? 0 : 1);
        const connect = jest.fn();
        const prisma = db(step);
        await createSocketAuthMiddleware(process.env.JWT_SECRET, prisma)({ handshake: { auth: { token } } }, connect);
        expect(prisma.user.findUnique.mock.calls[0][0].select.onboardingStep).toBe(true);
        if (step === -1) expect(connect).toHaveBeenCalledWith(expect.any(Error));
        else expect(connect).toHaveBeenCalledWith();
    }
});
