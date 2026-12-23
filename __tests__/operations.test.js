'use strict';
const request = require('supertest');
const express = require('express');
const { once } = require('node:events');
const { createOperations, classify } = require('../src/observability/operations');

test.each([
    ['/api/v1/business-os/transit/drivers', 'ride'], ['/api/v2/admin/system-health/operations', null],
    ['/api/dine-in/tabs/9', 'eat'], ['/api/business-os/retail/stock', 'shop'],
    ['/api/business-os/hotel/rooms', 'stay'], ['/api/marketplace/transit/search', 'ride'],
    ['/api/business/secret/locations', 'locations'], ['/api/business/secret/menu', 'eat'],
    ['/api/friends/chat/secret', 'chat'], ['/api/group-chats/abc', 'groups'],
    ['/api/telemetry/client', null], ['/api/admin/system-health/operations', null],
    ['/api/constructor', 'other'], ['/api/business-os/__proto__', 'other'], ['/metrics', null],
])('classifies %s using fixed keys', (path, area) => expect(classify(path)).toBe(area));

test('collects real requests while no dashboard is open and never exposes request text', async () => {
    const ops = createOperations();
    const app = express();
    app.use(ops.observe);
    app.use((req, res) => res.sendStatus(503));
    await request(app).get('/api/business/private-name/menu?id=private-query').set('Authorization', 'Bearer private-token');
    await request(app).get('/api/admin/system-health/operations');
    const snapshot = ops.snapshot();
    expect(Object.keys(snapshot.areas)).toEqual(['eat']);
    expect(snapshot.areas.eat).toMatchObject({ requests: 1, serverErrors: 1 });
    expect(snapshot.runtime.cpuPercent).toBeNull();
    expect(snapshot.alerts).toEqual([]);
    expect(ops.metrics() + JSON.stringify(snapshot)).not.toContain('private-');
    expect(ops.metrics()).toContain('azm_http_requests_total{area="shop",status_class="5xx"} 0');
    expect(ops.metrics()).toContain('azm_http_request_duration_seconds_bucket{area="eat",le="+Inf"} 1');
});

test('alert boundaries, histogram overflow and expiry keep history bounded', () => {
    let time = 0;
    const ops = createOperations(() => time);
    ops.add('ride', '5xx', 1000);
    for (let i = 0; i < 18; i++) ops.add('ride', '2xx', 999);
    expect(ops.snapshot().alerts).toEqual([]);
    ops.add('ride', '4xx', 999);
    expect(ops.snapshot().alerts).toEqual([{ area: 'ride', reason: 'errors' }]);
    ops.add('ride', '5xx', 10001);
    expect(ops.snapshot().alerts).toContainEqual({ area: 'ride', reason: 'latency' });
    ops.add('chat', 'aborted', 10001);
    expect(ops.snapshot().areas.chat).toMatchObject({ aborted: 1, p95Millis: null });
    time += 300000;
    expect(ops.snapshot()).toMatchObject({ alerts: [], areas: {} });
    expect(ops.snapshot().history[0].requests).toBe(22);
    time += 3600000;
    expect(ops.snapshot().history).toHaveLength(60);
    expect(ops.snapshot().history.every(r => r.requests === 0)).toBe(true);
});

test('accepts bounded aggregate client counters only, and distinguishes silence from zero', async () => {
    let now = 0;
    const ops = createOperations(() => now);
    const app = express().use(express.json()).post('/', ops.ingest);
    const counts = { frames: 4, slowFrames: 1, assistantOpened: 1, assistantSuggested: 0, assistantAccepted: 0, assistantFailed: 0 };
    for (const body of [{}, { counts, id: 123 }, { counts: { ...counts, text: 'private' } },
        ...[5, -1, '1', 1.5, null, 100001].map(slowFrames => ({ counts: { ...counts, slowFrames } }))]) {
        await request(app).post('/').send(body).expect(400);
    }
    expect(ops.snapshot().client).toBeNull();
    await request(app).post('/').send({ counts }).expect(204);
    expect(ops.snapshot().client).toEqual({ reports: 1, ...counts });
    now += 300000;
    expect(ops.snapshot().client).toBeNull();
    expect(ops.metrics()).toContain('azm_client_events_total{event="frames"} 4');
});

test('exporter binds loopback only and rejects browser origins or foreign hosts', async () => {
    const ops = createOperations();
    const server = ops.start(0);
    try {
        await once(server, 'listening');
        expect(server.address().address).toBe('127.0.0.1');
        await request(server).get('/metrics').expect(200).expect('Content-Type', /0\.0\.4/);
        await request(server).get('/metrics').set('Host', 'other').expect(404);
        await request(server).get('/metrics').set('Origin', 'https://example.org').expect(404);
        await request(server).get('/').expect(404);
    } finally {
        ops.stop();
    }
});

test('disabled routes collect nothing, authenticated reports are limited per account and reach the private read', async () => {
    const old = process.env.OPERATIONS_ENABLED;
    const next = (req, res, done) => done();
    const auth = (req, res, done) => {
        if (!req.headers.authorization) return res.sendStatus(401);
        req.user = { id: req.headers.authorization };
        done();
    };
    function setup(value) {
        process.env.OPERATIONS_ENABLED = value;
        let ops;
        jest.isolateModules(() => { ops = require('../src/observability/operations'); });
        const app = express().use(express.json());
        ops.mountClient(app, next, [auth]);
        app.get('/ops', ops.getOperations);
        return request(app);
    }
    try {
        const off = setup('0');
        const path = '/api/telemetry/client';
        await off.post(path).expect(404);
        await off.get('/ops').expect(404);
        const on = setup('1');
        const counts = { frames: 100, slowFrames: 4, assistantOpened: 3, assistantSuggested: 2, assistantAccepted: 1, assistantFailed: 0 };
        await on.post(path).send({ counts }).expect(401);
        for (let i = 0; i < 7; i++) {
            await on.post(path).set('Authorization', 'one').send({ counts }).expect(i === 6 ? 429 : 204);
        }
        await on.post(path).set('Authorization', 'two').send({ counts }).expect(204);
        const { body } = await on.get('/ops').expect(200).expect('Cache-Control', 'private, no-store');
        expect(body.data.client).toMatchObject({ reports: 7, frames: 700, assistantAccepted: 7 });
    } finally {
        if (old === undefined) delete process.env.OPERATIONS_ENABLED;
        else process.env.OPERATIONS_ENABLED = old;
    }
});

test('client report paths are excluded from access logs and HTTP traces across API versions', () => {
    const report = require('../src/observability/clientReport');
    expect(report({ url: '/api/telemetry/client' })).toBe(true);
    expect(report({ originalUrl: '/api/v1/telemetry/client/?debug=1', url: '/' })).toBe(true);
    expect(report({ url: '/api/telemetry/client-notes' })).toBe(false);
    expect(report({ url: '/api/orders?next=/api/telemetry/client' })).toBe(false);
});
