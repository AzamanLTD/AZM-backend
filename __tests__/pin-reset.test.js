// =============================================================================
// Forgotten PIN without a database: what this server offers, what it refuses
// before looking anything up, and which new PINs are too easy.
// =============================================================================
'use strict';

const mockEmail = { provider: 'resend', send: jest.fn(async () => ({ success: true })) };
jest.mock('../services/emailService', () => mockEmail);
const mockApps = [{}];
jest.mock('firebase-admin/app', () => ({ getApps: () => mockApps }));
jest.mock('../middleware/authMiddleware', () => ({ protect: (req, _res, next) => { req.user = { id: 1 }; next(); }, adminOnly: (_req, res) => res.sendStatus(403) }));

const express = require('express');
const request = require('supertest');
const { AUTH_CREDENTIAL_ROUTES } = require('../src/routes');
const { whyEasy } = require('../services/signIn/easyPin');

const saved = process.env.PUBLIC_APP_URL;
const smsService = { sendSMS: jest.fn() };
let user;
let app;

beforeEach(() => {
    process.env.PUBLIC_APP_URL = 'https://app.test';
    mockEmail.provider = 'resend';
    mockApps.splice(0, mockApps.length, {});
    user = { id: 1, email: 'person@example.test', googleId: 'g', appleId: null, pinHash: null };
    app = express();
    app.set('trust proxy', true);
    app.set('smsService', smsService);
    app.set('prisma', { user: { findUnique: jest.fn(async () => user) } });
    app.use(express.json());
    app.use('/api/auth', require('../routes/authRoutes'));
    app.use('/api/security', require('../routes/securityRoutes'));
});
afterAll(() => { if (saved === undefined) delete process.env.PUBLIC_APP_URL; else process.env.PUBLIC_APP_URL = saved; });

let last = 0;
const post = (path, body) => { last += 1; return request(app).post(path).set('X-Forwarded-For', `203.0.113.${last}`).send(body); };

test('only what works is offered, for the server and for the account', async () => {
    const server = async () => (await request(app).get('/api/auth/pin-reset/options')).body;
    const mine = async () => (await request(app).get('/api/security/app-unlock/capabilities')).body.data.forgotPin;
    expect(await server()).toEqual({ success: true, email: true, google: true, apple: true, support: 'support@azaman.me' });
    expect(await mine()).toEqual({ email: true, google: true, apple: false });
    mockEmail.provider = 'mock';
    expect((await server()).email).toBe(false);
    expect(await mine()).toEqual({ email: false, google: true, apple: false });
    mockApps.length = 0;
    expect(await server()).toMatchObject({ email: false, google: false, apple: false });
    expect(await mine()).toEqual({ email: false, google: false, apple: false });
});

test('a server without email says so and names the other way, before any look-up', async () => {
    mockEmail.provider = 'mock';
    const res = await post('/api/auth/pin-reset', { email: user.email });
    expect([res.status, res.body.code]).toEqual([503, 'RESET_CHANNEL_UNAVAILABLE']);
    expect(res.body.message).toContain('Google or Apple');
    expect(app.get('prisma').user.findUnique).not.toHaveBeenCalled();
});

test.each([[{}], [{ email: 'nope' }], [{ email: { contains: '@' } }]])('%j is not an address', async (body) => {
    expect((await post('/api/auth/pin-reset', body)).body.code).toBe('EMAIL_REQUIRED');
});

test('a new PIN is judged before the proof is read, on both ways', async () => {
    for (const path of ['/api/auth/pin-reset/confirm', '/api/security/pin/reset']) {
        for (const [newPin, code] of [[undefined, 'PIN_FORMAT_INVALID'], [2749, 'PIN_FORMAT_INVALID'], ['27491', 'PIN_FORMAT_INVALID'], ['1234', 'PIN_TOO_EASY']]) {
            const res = await post(path, { newPin });
            expect([res.status, res.body.code]).toEqual([400, code]);
        }
    }
    expect(app.get('prisma').user.findUnique).not.toHaveBeenCalled();
});

test('the PINs people try first are refused, and others are not', () => {
    for (const pin of ['0000', '9999', '1234', '4321', '0123', '7890', '0987', '1212', '1987', '2004']) expect(whyEasy(pin)).toEqual(expect.any(String));
    for (const pin of ['2749', '1357', '1221', '8190', '0912', '1123']) expect(whyEasy(pin)).toBeNull();
});

test('asking and confirming count as sign-in tries for an address, and no text is ever sent', () => {
    expect(AUTH_CREDENTIAL_ROUTES).toEqual(expect.arrayContaining([['post', '/pin-reset'], ['post', '/pin-reset/confirm']]));
    expect(smsService.sendSMS).not.toHaveBeenCalled();
});
