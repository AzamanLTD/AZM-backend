/**
 * /healthz and /readyz semantics (WP-H §8).
 *
 * Liveness must not depend on any dependency; readiness must be gated by the
 * database and only by Redis when the deployment declares Redis required.
 */
const express = require('express');
const request = require('supertest');
const { mountHealthRoutes } = require('../src/routes/health');
const { adapterStatus } = require('../src/lib/redisConnection');
const { configureMiddleware } = require('../src/middleware/appMiddleware');

function appWith({ dbUp = true, redis = 'connected', env = {}, findUnique = jest.fn(async () => null) } = {}) {
    const saved = { ...process.env };
    delete process.env.LEGACY_HEALTH_VERSION_GATE;
    delete process.env.REDIS_REQUIRED;
    Object.assign(process.env, env);
    const app = express();
    const query = jest.fn(async () => {
        if (!dbUp) throw new Error('down');
        return [{ ok: 1 }];
    });
    mountHealthRoutes(app, {
        prisma: {
            $queryRaw: query,
            globalSettings: { findUnique },
        },
        workerStatus: {},
        redisStatusRef: typeof redis === 'function' ? redis : () => redis,
        APP_VERSION: '1.0.0-test',
        IS_PRODUCTION: false,
    });
    return { app, query, findUnique, restore: () => { process.env = saved; } };
}

async function call(app, path) {
    const server = app.listen(0);
    try {
        const port = server.address().port;
        const res = await fetch(`http://127.0.0.1:${port}${path}`);
        return { status: res.status, body: await res.json() };
    } finally {
        await new Promise((r) => server.close(r));
    }
}

test('the security contact is plain UTF-8 text and independent of the database', async () => {
    const { app, query, findUnique, restore } = appWith({ dbUp: false });
    const res = await request(app).get('/.well-known/security.txt');
    restore();
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/^text\/plain; charset=utf-8$/i);
    expect(res.text).toBe('Contact: mailto:pyprophunt@gmail.com\nExpires: 2027-11-30T00:00:00Z\n');
    expect(query).not.toHaveBeenCalled();
    expect(findUnique).not.toHaveBeenCalled();
});

describe('/healthz and /readyz', () => {
    test('the container probe reaches liveness while production keeps HTTP redirects', async () => {
        const app = express();
        configureMiddleware(app, { IS_PRODUCTION: true });
        mountHealthRoutes(app, { prisma: {} });
        const probe = await request(app).get('/healthz').set('X-Forwarded-Proto', 'https');
        expect(probe.status).toBe(200);
        expect(probe.body).toEqual({ status: 'ok' });
        await request(app).get('/healthz').expect(301);
        await request(app).post('/api/auth/admin-session/login').expect(301);
    });

    test('liveness is 200 even when the database is down', async () => {
        const { app, restore, query, findUnique } = appWith({ dbUp: false });
        const res = await call(app, '/healthz');
        restore();
        expect(res.status).toBe(200);
        expect(res.body).toEqual({ status: 'ok' });
        expect(query).not.toHaveBeenCalled();
        expect(findUnique).not.toHaveBeenCalled();
    });

    test('readiness is 200 when the database answers', async () => {
        const { app, restore, query } = appWith({ dbUp: true });
        const res = await call(app, '/readyz');
        restore();
        expect(res.status).toBe(200);
        expect(query).toHaveBeenCalledTimes(1);
        expect(res.body).toEqual({ status: 'ready' });
    });

    test('readiness is 503 when the database is down', async () => {
        const { app, restore } = appWith({ dbUp: false });
        const res = await call(app, '/readyz');
        restore();
        expect(res.status).toBe(503);
        expect(res.body).toEqual({ status: 'not_ready' });
    });

    test('a Redis outage stays private and does not gate readiness by default', async () => {
        const { app, restore } = appWith({ redis: 'disconnected' });
        const res = await call(app, '/readyz');
        restore();
        expect(res.status).toBe(200);
        expect(res.body).toEqual({ status: 'ready' });
    });

    test.each(['disconnected', 'not_configured', 'connecting', 'unknown'])('required Redis in state %s gates readiness', async (redis) => {
        const { app, restore } = appWith({ redis, env: { REDIS_REQUIRED: '1' } });
        const res = await call(app, '/readyz');
        restore();
        expect(res.status).toBe(503);
        expect(res.body).toEqual({ status: 'not_ready' });
    });

    test('required Redis waits for both clients and follows reconnections', async () => {
        const publisher = { status: 'connect' };
        const subscriber = { status: 'ready' };
        const { app, restore } = appWith({
            redis: () => adapterStatus(publisher, subscriber),
            env: { REDIS_REQUIRED: '1' },
        });
        try {
            await request(app).get('/readyz').expect(503, { status: 'not_ready' });
            publisher.status = 'ready';
            await request(app).get('/readyz').expect(200, { status: 'ready' });
            subscriber.status = 'reconnecting';
            await request(app).get('/readyz').expect(503, { status: 'not_ready' });
            subscriber.status = 'ready';
            await request(app).get('/readyz').expect(200, { status: 'ready' });
        } finally {
            restore();
        }
    });
});

describe('/health tells a stranger little', () => {
    test('a healthy database needs no settings lookup by default', async () => {
        const { app, restore, query, findUnique } = appWith({ dbUp: true });
        const res = await call(app, '/health');
        restore();
        expect(res.status).toBe(200);
        expect(res.body).toEqual({ status: 'healthy' });
        expect(query).toHaveBeenCalledTimes(1);
        expect(findUnique).not.toHaveBeenCalled();
    });

    test('with the database down it says so, no more', async () => {
        const { app, restore } = appWith({ dbUp: false });
        const res = await call(app, '/health');
        restore();
        expect(res.status).toBe(503);
        expect(res.body).toEqual({ status: 'unhealthy' });
    });

    test('how it runs inside asks who is there', async () => {
        const { app, restore } = appWith({ dbUp: true });
        const res = await call(app, '/api/admin/system-health/details');
        restore();
        expect(res.status).toBe(401);
        expect(JSON.stringify(res.body)).not.toMatch(/workers|release/);
    });

    test('each administrator page here names its right', () => {
        const layers = [];
        mountHealthRoutes({
            get: (path, ...chain) => layers.push([path, chain]),
            post: (path, ...chain) => layers.push([path, chain]),
        }, { prisma: {}, workerStatus: {}, redisStatusRef: () => '', APP_VERSION: '', IS_PRODUCTION: true });
        const admin = layers.filter(([path]) => path.startsWith('/api/admin/'));
        expect(admin.length).toBe(2);
        for (const [path, chain] of admin) {
            expect([path, chain.some((fn) => fn.adminRight)]).toEqual([path, true]);
        }
    });
});

describe('public app update policy', () => {
    const versionGate = { minVersion: '2.0.0', updateUrl: 'https://example.org/update', message: 'Please update.' };
    const settings = {
        minAppVersion: versionGate.minVersion, forceUpdateUrl: versionGate.updateUrl,
        updateMessage: versionGate.message, internalOnly: 'private',
    };
    const legacy = { LEGACY_HEALTH_VERSION_GATE: 'true' };

    test('the app can read exactly the pre-sign-in policy without a separate health query', async () => {
        const { app, restore, query, findUnique } = appWith({ findUnique: jest.fn(async () => settings) });
        const res = await call(app, '/app-version');
        restore();
        expect(res).toEqual({ status: 200, body: { versionGate } });
        expect(query).not.toHaveBeenCalled();
        expect(findUnique).toHaveBeenCalledWith({
            where: { id: 1 },
            select: { minAppVersion: true, forceUpdateUrl: true, updateMessage: true },
        });
    });

    test('no settings means no update policy', async () => {
        const { app, restore } = appWith();
        const res = await call(app, '/app-version');
        restore();
        expect(res).toEqual({ status: 200, body: { versionGate: null } });
    });

    test('older app releases get the same policy on health only by explicit opt-in', async () => {
        const { app, restore } = appWith({ env: legacy, findUnique: async () => settings });
        const res = await call(app, '/health');
        restore();
        expect(res).toEqual({ status: 200, body: { status: 'healthy', versionGate } });
    });

    test('a policy failure stays private and never changes the legacy health status', async () => {
        const { app, restore } = appWith({ env: legacy, findUnique: async () => { throw new Error('private'); } });
        const policy = await call(app, '/app-version');
        const health = await call(app, '/health');
        restore();
        expect(policy).toEqual({ status: 503, body: { versionGate: null } });
        expect(health).toEqual({ status: 200, body: { status: 'healthy', versionGate: null } });
    });
});
