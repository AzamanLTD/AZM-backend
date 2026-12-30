'use strict';

jest.mock('../src/config/logger', () => ({
    info: jest.fn(), debug: jest.fn(), warn: jest.fn(), error: jest.fn(),
}));

const express = require('express');
const request = require('supertest');
const logger = require('../src/config/logger');
const { configureMiddleware } = require('../src/middleware/appMiddleware');
const { mountErrorHandlers } = require('../src/middleware/errorHandler');

const login = '/api/auth/admin-session/login';
const telemetry = '/api/v1/telemetry/client';
const https = (r) => r.set('X-Forwarded-Proto', 'https');

function server(isProduction = true) {
    const app = express();
    configureMiddleware(app, { IS_PRODUCTION: isProduction });
    const reached = jest.fn((req, res) => res.json({ body: req.body, raw: req.rawBody }));
    app.post([login, telemetry, '/webhook'], reached);
    app.get('/failure', () => { throw new SyntaxError('Internal error'); });
    mountErrorHandlers(app, { isProduction });
    logger.error.mockClear();
    return { app, reached };
}

function checkHeaders(res) {
    expect(res.headers['content-security-policy']).toBe("default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
    expect(res.headers['permissions-policy']).toBe('camera=(), microphone=(), geolocation=(), payment=(), usb=()');
    expect(res.headers['strict-transport-security']).toBe('max-age=31536000; includeSubDomains');
    expect(res.headers['x-frame-options']).toBe('DENY');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['x-powered-by']).toBeUndefined();
    expect(res.headers['x-request-id']).toBeTruthy();
}

describe('JSON requests and response headers', () => {
    test.each([[login, true], [login, false], [telemetry, true]])(
        'malformed JSON on %s (production %s) stays out of handlers, logs and replies',
        async (path, isProduction) => {
            const { app, reached } = server(isProduction);
            const res = await https(request(app).post(path)).type('json').send('{"password":"private",}');
            expect(res.status).toBe(400);
            expect(res.body).toEqual({ success: false, code: 'INVALID_JSON', message: 'The request body must be valid JSON.' });
            expect(reached).not.toHaveBeenCalled();
            expect(logger.error).not.toHaveBeenCalled();
            checkHeaders(res);
        }
    );

    test.each([[telemetry, 2048], [login, 2 * 1024 * 1024]])('the JSON size limit still applies on %s', async (path, limit) => {
        const { app, reached } = server();
        const res = await https(request(app).post(path)).send({ text: 'a'.repeat(limit) });
        expect(res.status).toBe(413);
        expect(res.body.code).toBe('BODY_TOO_LARGE');
        expect(reached).not.toHaveBeenCalled();
        expect(logger.error).not.toHaveBeenCalled();
    });

    test('an unsupported JSON charset returns 415', async () => {
        const { app, reached } = server();
        const res = await https(request(app).post(login)).set('Content-Type', 'application/json; charset=iso-8859-1').send('{}');
        expect(res.status).toBe(415);
        expect(res.body.code).toBe('UNSUPPORTED_ENCODING');
        expect(reached).not.toHaveBeenCalled();
    });

    test('the webhook handler still receives the original UTF-8 text alongside parsed JSON', async () => {
        const { app } = server();
        const raw = '{ "amount": "GH₵ 10" }\n';
        const res = await https(request(app).post('/webhook')).type('json').send(raw);
        expect(res.status).toBe(200);
        expect(res.body).toEqual({ body: { amount: 'GH₵ 10' }, raw });
        checkHeaders(res);
    });

    test('an internal syntax error still reaches the server error handler', async () => {
        const { app } = server();
        const res = await https(request(app).get('/failure'));
        expect(res.status).toBe(500);
        expect(res.body).toEqual({ success: false, error: 'Internal Server Error' });
        expect(logger.error).toHaveBeenCalled();
        checkHeaders(res);
    });

    test('private proof files retain their route-specific sandbox', async () => {
        const { app } = server();
        const res = await https(request(app).get('/uploads/proofs/'));
        expect(res.status).toBe(404);
        expect(res.headers['content-security-policy']).toBe("default-src 'none'; sandbox");
        expect(res.headers['cache-control']).toBe('private, no-store');
    });
});

test('the shared sign-in budget includes malformed credentials once and omits session refresh', async () => {
    const { authLimiter } = require('../middleware/rateLimitMiddleware');
    const recent = require('../src/observability/recentRequests');
    const app = express();
    configureMiddleware(app, { IS_PRODUCTION: false, authLimiter });
    app.post(login, authLimiter, (req, res) => res.sendStatus(204));
    app.post('/api/auth/refresh', (req, res) => res.sendStatus(204));
    app.get('/api/admin/system-health/requests', (req, res) => {
        req.user = { id: 42 };
        req.effectiveAdminRole = 'SUPER_ADMIN';
        return recent.getRequests(req, res);
    });
    for (let i = 0; i < 4; i++) await request(app).post(login).send({}).expect(204);
    await request(app).post(login).type('json').send('{"neverRecordMe":').expect(400);
    await request(app).post(login).send({}).expect(429);
    await request(app).post('/api/auth/refresh').send({}).expect(204);
    const feed = await request(app).get('/api/admin/system-health/requests').expect(200);
    expect(feed.text).not.toContain('neverRecordMe');
    expect(feed.body.data.events).toEqual(expect.arrayContaining([
        expect.objectContaining({ area: 'Admin sign-in', status: 400, signal: 'invalid_json' }),
        expect.objectContaining({ area: 'Admin sign-in', status: 429, signal: 'rate_limited' }),
    ]));
});
