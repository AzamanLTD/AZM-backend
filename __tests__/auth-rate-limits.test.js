// =============================================================================
// /api/auth: the login limiter is for password attempts only.
//
// Everything under /api/auth shared the login limiter (5 a minute per
// address). The admin portal restores its session on every page load
// (POST /api/auth/admin-session), so the sixth load in a minute was 429 and
// the admin was signed out; the business portal's restore, the app's token
// refresh and sign-out, and the app's account read (GET /me/:id) used the
// same five.
//
// The registry's own /api/auth block (mountAuth) runs here with the real
// limiters and the real auth router: password attempts keep the login
// limiter, session restore / refresh / sign-out have their own (60 a minute),
// and the other auth reads the general limiter. Each app is built in a fresh
// module registry, so its limiters start empty.
// =============================================================================

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const fs = require('fs');
const path = require('path');
const express = require('express');
const request = require('supertest');

function build() {
    let built;
    jest.isolateModules(() => {
        const limiters = require('../middleware/rateLimitMiddleware');
        const registry = require('../src/routes/index');
        const app = express();
        app.set('prisma', {
            // A presented refresh token that is not on file.
            refreshToken: { findUnique: jest.fn(async () => null), findFirst: jest.fn(async () => null), updateMany: jest.fn(async () => ({ count: 0 })) },
            globalSettings: { findUnique: jest.fn(async () => null) },
        });
        app.use(express.json());
        registry.mountAuth(app, limiters);
        built = { app, registry };
    });
    return built;
}

const restoreAdmin = (app) => request(app).post('/api/auth/admin-session');
const restoreBusiness = (app) => request(app).post('/api/auth/business-session');
const refresh = (app) => request(app).post('/api/auth/refresh').send({});
// An empty body: refused by validation before any database read, but it is
// still a password attempt and is counted as one.
const login = (app, p = '/login') => request(app).post(`/api/auth${p}`).send({});

describe('restoring a session', () => {
    test('an admin reloading the portal 20 times in a minute stays signed in', async () => {
        const { app } = build();
        const statuses = [];
        for (let i = 0; i < 20; i += 1) statuses.push((await restoreAdmin(app)).status);
        // 401: no session cookie in this test. Never 429.
        expect(statuses).toEqual(Array(20).fill(401));
    });

    test('the business portal\'s restore, the app\'s refresh and sign-out are not password attempts either', async () => {
        const { app } = build();
        for (let i = 0; i < 8; i += 1) {
            expect((await restoreBusiness(app)).status).not.toBe(429);
            expect((await refresh(app)).status).not.toBe(429);
            expect((await request(app).post('/api/auth/admin-session/logout')).status).not.toBe(429);
        }
    });

    test('does not use up the login allowance', async () => {
        const { app } = build();
        for (let i = 0; i < 20; i += 1) await restoreAdmin(app);
        const statuses = [];
        for (let i = 0; i < 5; i += 1) statuses.push((await login(app)).status);
        expect(statuses).toEqual(Array(5).fill(400));
    });

    test('has its own limit: 60 a minute from one address, then 429', async () => {
        const { app } = build();
        const statuses = [];
        for (let i = 0; i < 60; i += 1) statuses.push((await (i % 2 ? restoreAdmin(app) : refresh(app))).status);
        expect(statuses.filter((s) => s === 429)).toEqual([]);
        expect((await restoreAdmin(app)).status).toBe(429);
    });
});

describe('password attempts', () => {
    test('keep the login limiter: 5 a minute from one address, then 429', async () => {
        const { app } = build();
        const statuses = [];
        for (let i = 0; i < 5; i += 1) statuses.push((await login(app)).status);
        expect(statuses).toEqual(Array(5).fill(400));
        expect((await login(app)).status).toBe(429);
    });

    test('the portals\' session logins, register and SSO share that limit', async () => {
        const { app } = build();
        const paths = ['/admin-session/login', '/business-session/login', '/register', '/sso', '/login'];
        for (const p of paths) expect([p, (await login(app, p)).status]).not.toEqual([p, 429]);
        expect((await login(app, '/admin-session/login')).status).toBe(429);
        // A restore still works after the password attempts are used up.
        expect((await restoreAdmin(app)).status).toBe(401);
    });
});

describe('other auth requests', () => {
    test('use the general limit, not the login one', async () => {
        const { app } = build();
        const res = await request(app).get('/api/auth/settings/rates');
        expect(res.headers['ratelimit-limit']).toBe('60');
        for (let i = 0; i < 10; i += 1) expect((await request(app).get('/api/auth/platform/config')).status).toBe(200);
    });
});

describe('the registry', () => {
    test('mounts /api/auth through mountAuth, and the server passes the session limiter', () => {
        const root = path.join(__dirname, '..');
        const registry = fs.readFileSync(path.join(root, 'src', 'routes', 'index.js'), 'utf8');
        expect(registry).toMatch(/mountAuth\(app, \{ authLimiter, sessionLimiter, generalLimiter \}\);/);
        expect(registry).not.toMatch(/app\.use\('\/api\/auth', authLimiter/);
        const server = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
        expect(server).toMatch(/mountRoutes\(app, \{[^}]*\bsessionLimiter\b/);
    });

    test('lists every password route and every session route of the auth router', () => {
        const { registry } = build();
        const router = require('../routes/authRoutes');
        const posts = router.stack.filter((l) => l.route && l.route.methods.post).map((l) => l.route.path);
        const listed = [...registry.AUTH_CREDENTIAL_ROUTES, ...registry.AUTH_SESSION_ROUTES].map(([, p]) => p);
        // Every POST but the push-token save is a password or session request.
        expect(posts.filter((p) => !listed.includes(p))).toEqual(['/fcm-token']);
        for (const p of listed) expect([p, posts.includes(p)]).toEqual([p, true]);
    });
});
