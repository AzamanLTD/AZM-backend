'use strict';

jest.mock('../src/config/logger', () => {
    const logger = { info() {}, warn() {}, error() {}, debug() {}, child: () => logger };
    return logger;
});
jest.mock('uuid', () => ({ v4: () => require('node:crypto').randomUUID() }));

const { openEveryDoor } = require('./helpers/everyDoor');
const { SusuService } = require('../services/susuService');

describe('launch route boundaries', () => {
    let house;
    beforeAll(async () => {
        process.env.JWT_SECRET ||= 'local-launch-routes-only-not-a-real-key';
        house = await openEveryDoor({});
    }, 120000);
    afterAll(async () => { await house?.close(); });

    test('retired routers and document uploads are absent while storefronts remain', () => {
        const paths = house.doors.map(d => d.path);
        // The phase-one middleware still lists the stopped trading POSTs.
        const stopped = require('../middleware/phaseOnePayments').STOPPED_POSTS;
        expect(paths.filter(p => /^\/api\/(vendor|ads|p2p|chat\/vendor-docs)(\/|$)/.test(p)).sort())
            .toEqual(stopped.filter(p => p.startsWith('/p2p/')).map(p => '/api' + p).sort());
        for (const name of ['business', 'storefront', 'chat', 'auth/sso']) {
            expect(paths.some(p => p === '/api/' + name || p.startsWith('/api/' + name + '/'))).toBe(true);
        }
    });

    test.each(['/api', '/api/v1'])('new accounts require SSO under %s', async (prefix) => {
        const response = await house.knock('POST', prefix + '/auth/register', { body: {} });
        expect(response.status).toBe(403);
        expect(JSON.parse(response.body).code).toBe('SSO_REQUIRED');
    });

    test.each([
        ['POST', '/api/vendor/xp/review'], ['GET', '/api/v1/vendor/stats/quick'],
        ['GET', '/api/p2p/ads'], ['POST', '/api/p2p/complete'],
        ['GET', '/api/ads/active'], ['POST', '/api/chat/vendor-docs'],
    ])('%s %s is retired before any account or upload work', async (method, path) => {
        const response = await house.knock(method, path);
        expect(response.status).toBe(403);
        expect(JSON.parse(response.body).code).toBe('FEATURE_RETIRED');
    });

    test('legacy trading points do not confer trust', () => {
        const score = (vendorXp) => SusuService.prototype._initialTrustScore({ role: 'USER', vendorXp });
        expect(score(5000)).toBe(score(0));
    });
});

test('identity approval preserves role and ends stale sessions', async () => {
    const prisma = {
        user: {
            findUnique: async () => ({ id: 7, role: 'USER', kycStatus: 'PENDING' }),
            updateMany: jest.fn(async () => ({ count: 1 })),
        },
        refreshToken: { updateMany: jest.fn() },
        auditLog: { create: jest.fn(async () => ({})) },
        $transaction: callback => callback(prisma),
    };
    const services = {
        prisma, socketio: { to: () => ({ emit: jest.fn() }) },
        notificationService: { sendNotification: jest.fn() },
    };
    const req = { body: { userId: 7 }, user: { id: 1 }, app: { get: key => services[key] } };
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    await require('../controllers/adminController').approveKyc(req, res);
    expect(res.status).toHaveBeenLastCalledWith(200);
    expect(prisma.user.updateMany).toHaveBeenCalledWith({
        where: { id: 7, kycStatus: 'PENDING' },
        data: { kycStatus: 'VERIFIED', tokenVersion: { increment: 1 } },
    });
    expect(prisma.refreshToken.updateMany).toHaveBeenCalledWith({
        where: { userId: 7, revokedAt: null }, data: { revokedAt: expect.any(Date) },
    });
});
