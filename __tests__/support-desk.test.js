/**
 * The walls around the support desk. No database: the account is a stub, and
 * the sign-in checks, the route registry and the migration are the real ones.
 *
 * WHAT THIS PROVES
 *   • a support person's sign-in is refused by every admin route and by every
 *     route that needs a sign-in, and reaches the desk only;
 *   • it opens no live connection and is nobody where sign-in is optional;
 *   • the desk refuses an app token, an account without the right, one whose
 *     right was taken a moment ago, and admin roles that do not hold it;
 *   • the portal's sign-in lets support people in without their balances or a
 *     token for anything else, and still refuses everyone else.
 */
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const express = require('express');
const jwt = require('jsonwebtoken');
const request = require('supertest');

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/accountDeletion/freeze', () => ({ ...jest.requireActual('../services/accountDeletion/freeze'), deletionFreeze: jest.fn(async () => null) }));
// The launch switch refuses money requests before the sign-in is read; here the sign-in must do it.
jest.mock('../middleware/phaseOnePayments', () => (_req, _res, next) => next());
jest.mock('../controllers/authController', () => ({ ...jest.requireActual('../controllers/authController'), login: jest.fn() }));

const { protect, adminOnly } = require('../middleware/authMiddleware');
const { signAccessToken } = require('../services/authTokenService');
const { SUPPORT_SCOPE } = require('../services/support/access');

const ROOT = path.join(__dirname, '..');
const PERSON = { id: 7, username: 'esi', displayName: 'Esi', role: 'USER', tokenVersion: 0, banStatus: 'ACTIVE', isDeleted: false };
const scoped = `Bearer ${signAccessToken(PERSON, { scope: SUPPORT_SCOPE })}`;
const fromTheApp = `Bearer ${signAccessToken(PERSON)}`;
const asAdmin = `Bearer ${signAccessToken({ ...PERSON, role: 'ADMIN' }, { door: 'ADMIN' })}`;

/** One account. `right`: holds the support right. `assigned`: a specialised admin role. */
function prismaWith({ right = true, assigned = null, user = {} } = {}) {
    const account = { ...PERSON, ...user };
    return {
        user: { findUnique: jest.fn(async () => account) },
        supportAgent: { findFirst: jest.fn(async () => (right ? { user: account } : null)), findMany: jest.fn(async () => []) },
        supportConversation: { groupBy: jest.fn(async () => []) },
        adminRoleAssignment: { findUnique: jest.fn(async () => (assigned ? { role: assigned, assignedAt: new Date() } : null)) },
        refreshToken: { update: jest.fn(async () => ({})) },
    };
}

describe('a support sign-in in the whole route registry', () => {
    const pass = (_req, _res, next) => next();
    let app;
    let routes;

    /** Every route in a router with the checks that run before its handler. */
    const routesIn = (prefix, router, before = []) => {
        const found = [];
        const guards = [...before];
        for (const layer of router.stack) {
            if (layer.route) {
                const own = layer.route.stack.map((l) => l.handle);
                const method = Object.keys(layer.route.methods).find((m) => m !== '_all') || 'get';
                for (const p of [layer.route.path].flat()) {
                    if (typeof p === 'string') found.push({ method, path: `${prefix}${p === '/' ? '' : p}`, guards: [...guards, ...own] });
                }
            } else if (layer.handle.stack) {
                found.push(...routesIn(prefix, layer.handle, guards));
            } else {
                guards.push(layer.handle);
            }
        }
        return found;
    };

    const browsing = process.env.AZM_MARKETPLACE_DISCOVERY_ENABLED;
    beforeAll(() => {
        // Switched off, those routes are "not found" to everybody, before any sign-in.
        process.env.AZM_MARKETPLACE_DISCOVERY_ENABLED = 'true';
        app = express();
        app.set('prisma', prismaWith());
        app.use(express.json());
        const use = app.use.bind(app);
        const mounted = [];
        app.use = (...args) => {
            if (typeof args[0] === 'string') for (const h of args.slice(1)) if (h?.stack) mounted.push([args[0], h]);
            return use(...args);
        };
        require('../src/routes/index').mountRoutes(app, {
            authLimiter: pass, sessionLimiter: pass, financialLimiter: pass, businessMoneyLimiter: pass, generalLimiter: pass, tillLiveLimiter: pass, webhookLimiter: pass,
        });
        const { protectActive } = require('../middleware/banGuardMiddleware');
        routes = mounted.flatMap(([prefix, router]) => routesIn(prefix, router))
            // middleware/testingBusinessMoney has the paths it stands before. It refuses
            // or passes on; the route that answers is in this list as well.
            .filter((r) => r.guards[r.guards.length - 1].name !== 'testingBusinessCheck')
            .map((r) => ({ ...r, signedIn: r.guards.includes(protect) || r.guards.includes(protectActive) }));
    });

    afterAll(() => {
        if (browsing === undefined) delete process.env.AZM_MARKETPLACE_DISCOVERY_ENABLED;
        else process.env.AZM_MARKETPLACE_DISCOVERY_ENABLED = browsing;
    });

    const send = (route, token) => request(app)[route.method](route.path.replace(/[:*]\w+\??/g, '1').replace(/[{}]/g, ''))
        .set('authorization', token).send({});

    test('every admin route checks the sign-in and refuses this one', async () => {
        const admin = routes.filter((r) => r.path.startsWith('/api/admin') || r.guards.includes(adminOnly));
        expect(admin.length).toBeGreaterThan(150);
        expect(admin.filter((r) => !r.signedIn).map((r) => `${r.method} ${r.path}`)).toEqual([]);
        const open = [];
        for (const route of admin) {
            const res = await send(route, scoped);
            if (res.status !== 403 || res.body.code !== 'OUT_OF_SCOPE') open.push(`${route.method} ${route.path} ${res.status}`);
        }
        expect(open).toEqual([]);
    });

    test('so does every other route that needs a sign-in', async () => {
        const others = routes.filter((r) => r.signedIn && !r.path.startsWith('/api/admin'));
        expect(others.length).toBeGreaterThan(500);
        const open = [];
        for (const route of others) {
            const res = await send(route, scoped);
            if (res.body.code !== 'OUT_OF_SCOPE') open.push(`${route.method} ${route.path} ${res.status}`);
        }
        expect(open).toEqual([]);
    }, 120000);

    test('the desk is the one place that accepts it', async () => {
        expect((await request(app).get('/api/support-desk/people').set('authorization', scoped)).status).toBe(200);
        expect((await request(app).get('/api/support').set('authorization', scoped)).body.code).toBe('OUT_OF_SCOPE');
    });
});

test('every place that reads an access token is one that knows about scopes', () => {
    const readers = [];
    const walk = (dir) => {
        for (const entry of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
            const file = `${dir}/${entry.name}`;
            if (entry.isDirectory()) walk(file);
            else if (/\.(c?js|ts)$/.test(entry.name) && fs.readFileSync(path.join(ROOT, file), 'utf8').includes('jwt.verify(')) readers.push(file);
        }
    };
    ['controllers', 'middleware', 'routes', 'services', 'src', 'utils', 'workers'].forEach(walk);
    expect(readers.sort()).toEqual([
        'middleware/adminBusinessScope.js',
        'middleware/authMiddleware.js',
        'middleware/optionalAuth.js',
        'middleware/rateLimitMiddleware.js', // only counts requests
        'services/businessOS/kioskCapability.js', // takes its own scope only
        'services/signIn/adminProof.js', // reads its own note, which signs nobody in
        'src/sockets/socketAuth.js',
        'src/sockets/wsBridge.js', // after socketAuth has admitted the connection
    ]);
});

describe('elsewhere a support sign-in is nobody', () => {
    test('no live connection', async () => {
        const { createSocketAuthMiddleware } = require('../src/sockets/socketAuth');
        const connect = (authorization) => new Promise((done) => {
            const socket = { handshake: { auth: { token: authorization.slice(7) } } };
            createSocketAuthMiddleware(process.env.JWT_SECRET, prismaWith())(socket, done);
        });
        expect(await connect(scoped)).toBeInstanceOf(Error);
        expect(await connect(fromTheApp)).toBeUndefined();
    });

    test.each([
        ['optionalAuth', require('../middleware/optionalAuth').optionalAuth],
        ['adminBusinessScope', require('../middleware/adminBusinessScope').adminBusinessScope],
    ])('%s does not sign it in', async (_name, middleware) => {
        const run = async (authorization) => {
            const req = { headers: { authorization }, app: { get: () => prismaWith() } };
            await middleware(req, {}, () => {});
            return req.user?.id;
        };
        expect(await run(scoped)).toBeUndefined();
        expect(await run(fromTheApp)).toBe(7);
    });
});

describe('who reaches the desk', () => {
    const visit = (prisma, token) => {
        const app = express();
        app.set('prisma', prisma);
        app.use('/d', require('../routes/supportDeskRoutes'));
        return request(app).get('/d/people').set('authorization', token);
    };

    test('a support sign-in, while the right is held and the account is active', async () => {
        expect((await visit(prismaWith(), scoped)).status).toBe(200);
        expect((await visit(prismaWith({ right: false }), scoped)).body.code).toBe('SUPPORT_RIGHT_REQUIRED');
        expect((await visit(prismaWith({ user: { banStatus: 'BANNED_INDEF' } }), scoped)).body.code).toBe('BANNED');
        expect((await visit(prismaWith({ user: { tokenVersion: 1 } }), scoped)).body.code).toBe('TOKEN_STALE');
    });

    test('not a token from the app, even with the right', async () => {
        const res = await visit(prismaWith(), fromTheApp);
        expect([res.status, res.body.code]).toEqual([403, 'SUPPORT_RIGHT_REQUIRED']);
    });

    test.each([
        [null, 200], ['SUPER_ADMIN', 200], ['SUPPORT_ADMIN', 200],
        ['FINANCE_ADMIN', 403], ['COMPLIANCE_ADMIN', 403], ['READ_ONLY_ADMIN', 403],
    ])('an admin whose role is %s gets %i', async (assigned, status) => {
        expect((await visit(prismaWith({ right: false, assigned, user: { role: 'ADMIN' } }), asAdmin)).status).toBe(status);
    });

    test('an admin signed in to the app is not at the desk', async () => {
        const inApp = `Bearer ${signAccessToken({ ...PERSON, role: 'ADMIN' })}`;
        expect((await visit(prismaWith({ right: true, assigned: 'SUPER_ADMIN', user: { role: 'ADMIN' } }), inApp)).status).toBe(403);
    });

    test('an admin role without it can be given the right like anyone', async () => {
        expect((await visit(prismaWith({ assigned: 'FINANCE_ADMIN', user: { role: 'ADMIN' } }), asAdmin)).status).toBe(200);
    });
});

describe('signing in to the admin portal', () => {
    const authController = require('../controllers/authController');
    const session = require('../controllers/adminSessionController');
    const signIn = async (prisma) => {
        authController.login.mockImplementation(async (_req, res) => res.status(200).json({
            success: true, accessToken: 'an-app-token', refreshToken: 'refresh-1', refreshExpiresAt: '2030-01-01T00:00:00.000Z',
            user: { id: 7, username: 'esi', role: 'USER', availableBalance: '120.00' },
        }));
        const app = express();
        app.set('prisma', prisma);
        app.post('/login', session.login);
        return request(app).post('/login');
    };

    test('a support person gets a token for the desk and no balances', async () => {
        const res = await signIn(prismaWith());
        expect(res.status).toBe(200);
        expect(res.body.user).toEqual({ id: 7, username: 'esi', displayName: 'Esi', role: 'USER', access: 'support' });
        expect(jwt.verify(res.body.accessToken, process.env.JWT_SECRET)).toMatchObject({ id: 7, role: 'USER', scope: 'support' });
        expect(res.text).not.toContain('refresh-1');
        expect(res.text).not.toContain('an-app-token');
        expect(res.headers['set-cookie'][0]).toMatch(/^azm_admin_refresh=refresh-1;.*HttpOnly/);
    });

    test('someone without the right is refused, and their session ended', async () => {
        const prisma = prismaWith({ right: false });
        const res = await signIn(prisma);
        expect(res.status).toBe(403);
        expect(res.headers['set-cookie']).toBeUndefined();
        expect(prisma.refreshToken.update).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'refresh-1' } }));
    });

    test('a right that cannot be checked lets nobody in', async () => {
        const prisma = prismaWith();
        prisma.supportAgent.findFirst.mockRejectedValue(new Error('down'));
        expect((await signIn(prisma)).status).toBe(403);
        prisma.supportAgent.findFirst.mockRejectedValue(Object.assign(new Error('no table'), { code: 'P2021' }));
        expect((await signIn(prisma)).status).toBe(403);
    });

    test('a refused password or a wanted two-step code is passed on as it is', async () => {
        const prisma = prismaWith();
        authController.login.mockImplementation(async (_req, res) => res.status(401).json({ success: false, code: 'SSO_TOTP_REQUIRED' }));
        const app = express();
        app.set('prisma', prisma);
        app.post('/login', session.login);
        const res = await request(app).post('/login');
        expect([res.status, res.body.code]).toEqual([401, 'SSO_TOTP_REQUIRED']);
        expect(prisma.supportAgent.findFirst).not.toHaveBeenCalled();
    });

    describe('restoring the session', () => {
        const restore = (right) => {
            const prisma = prismaWith({ right });
            prisma.refreshToken.findUnique = jest.fn(async () => ({ id: 'refresh-1', revokedAt: null, expiresAt: new Date(Date.now() + 60000), user: PERSON }));
            prisma.refreshToken.updateMany = jest.fn(async () => ({ count: 1 }));
            prisma.refreshToken.create = jest.fn(async () => ({}));
            const app = express();
            app.set('prisma', prisma);
            app.post('/restore', session.bootstrap);
            return request(app).post('/restore').set('cookie', 'azm_admin_refresh=refresh-1');
        };

        test('keeps a support person at the desk', async () => {
            const res = await restore(true);
            expect(res.status).toBe(200);
            expect(res.body.user.access).toBe('support');
            expect(jwt.decode(res.body.accessToken).scope).toBe('support');
        });

        test('ends once the right is taken away', async () => {
            const res = await restore(false);
            expect([res.status, res.body.code]).toEqual([403, 'ADMIN_REQUIRED']);
        });
    });
});

describe('the migration on a PostgreSQL engine (PGlite, in memory)', () => {
    let seen;
    beforeAll(() => {
        const out = execFileSync(process.execPath, [path.join(ROOT, 'test-support/support-desk-pglite-run.js')], { encoding: 'utf8', timeout: 60000 });
        seen = JSON.parse(out.split('\n').find((l) => l.startsWith('RESULT ')).slice(7));
    }, 90000);

    test('one conversation and one message for each sendOnceId, and no empty or impossible shift', () => {
        expect(seen.opened).toEqual({ first: 'accepted', again: '23505', other: 'accepted' });
        expect(seen.said).toEqual({ first: 'accepted', again: '23505', staff: 'accepted' });
        expect(seen.shifts).toEqual({ first: 'accepted', again: '23505', empty: '23514', late: '23514' });
    });

    test('a conversation outlives the staff account that had it, and goes with the person who wrote it', () => {
        expect(seen.afterStaffDeleted).toEqual({
            conversations: [{ id: 'c1', assignedToId: null }, { id: 'c3', assignedToId: null }],
            messages: [{ id: 'm1', authorId: 1 }, { id: 'm3', authorId: null }],
            shifts: 0,
        });
        expect(seen.afterPersonDeleted).toEqual({ conversations: [{ id: 'c3' }], messages: 0 });
    });
});
