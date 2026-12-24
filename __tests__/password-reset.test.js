// =============================================================================
// Password reset without a database: what this server offers to send, what it
// refuses before looking anything up, and the limits per address.
// =============================================================================
'use strict';

const mockEmail = { provider: 'resend', send: jest.fn(async () => ({ success: true })) };
jest.mock('../services/emailService', () => mockEmail);

const express = require('express');
const request = require('supertest');
const { AUTH_CREDENTIAL_ROUTES } = require('../src/routes');
const { resolveOrigin, resolvePublicAppOrigin } = require('../src/config/publicAppUrl');

const NAMES = ['PUBLIC_APP_URL', 'BUSINESS_PORTAL_URL', 'ADMIN_PORTAL_URL'];
const saved = Object.fromEntries(NAMES.map((name) => [name, process.env[name]]));
const sms = { unlockDeliverability: jest.fn(), sendSMS: jest.fn() };
const prisma = { user: { findUnique: jest.fn(async () => null), findMany: jest.fn(async () => []) } };
let app;

beforeEach(() => {
    for (const name of NAMES) delete process.env[name];
    process.env.PUBLIC_APP_URL = 'https://app.test';
    mockEmail.provider = 'resend';
    sms.unlockDeliverability.mockReturnValue({ available: true });
    prisma.user.findUnique.mockClear();
    prisma.user.findMany.mockClear();
    app = express();
    app.set('trust proxy', true);
    app.set('prisma', prisma);
    app.set('smsService', sms);
    app.use(express.json());
    app.use('/api/auth', require('../routes/authRoutes'));
});
afterAll(() => {
    for (const name of NAMES) { if (saved[name] === undefined) delete process.env[name]; else process.env[name] = saved[name]; }
});

let last = 0;
const address = () => { last += 1; return `203.0.113.${last}`; };
const options = async (place) => (await request(app).get('/api/auth/password-reset/options').query({ place })).body;
const ask = (body, from = address()) => request(app).post('/api/auth/password-reset').set('X-Forwarded-For', from).send(body);

test('only what this server can really send is offered, and where to write is always said', async () => {
    expect(await options('app')).toEqual({ success: true, email: true, text: true, support: 'support@azaman.me' });
    expect((await options('business')).email).toBe(false);
    process.env.BUSINESS_PORTAL_URL = 'https://business.test';
    expect((await options('business')).email).toBe(true);
    process.env.BUSINESS_PORTAL_URL = 'https://business.test/login?next=x';
    expect((await options('business')).email).toBe(false);
    mockEmail.provider = 'mock';
    sms.unlockDeliverability.mockReturnValue({ available: false, reason: 'MOCK_PROVIDER' });
    expect(await options('app')).toEqual({ success: true, email: false, text: false, support: 'support@azaman.me' });
});

test('asking on a channel that cannot send says so, and points to support', async () => {
    mockEmail.provider = 'mock';
    sms.unlockDeliverability.mockReturnValue({ available: false });
    for (const body of [{ channel: 'email', email: 'person@example.test' }, { channel: 'text', phoneNumber: '+233240000001' }]) {
        const res = await ask(body);
        expect([res.status, res.body.code]).toEqual([503, 'RESET_CHANNEL_UNAVAILABLE']);
        expect(res.body.message).toContain('support@azaman.me');
    }
    expect(prisma.user.findUnique).not.toHaveBeenCalled();
    expect(prisma.user.findMany).not.toHaveBeenCalled();
});

test.each([
    [{}, 'CHANNEL_REQUIRED'], [{ channel: 'pigeon' }, 'CHANNEL_REQUIRED'],
    [{ channel: 'email' }, 'EMAIL_REQUIRED'], [{ channel: 'email', email: 'nope' }, 'EMAIL_REQUIRED'], [{ channel: 'email', email: { contains: '@' } }, 'EMAIL_REQUIRED'],
    [{ channel: 'text' }, 'PHONE_REQUIRED'], [{ channel: 'text', phoneNumber: 'abc' }, 'PHONE_REQUIRED'], [{ channel: 'text', phoneNumber: ['+233240000001'] }, 'PHONE_REQUIRED'],
])('%j is refused with %s', async (body, code) => {
    const res = await ask(body);
    expect([res.status, res.body.code]).toEqual([400, code]);
});

test('the answer goes out before the account is looked up', async () => {
    let answered = false;
    let lookedUpAfter = null;
    prisma.user.findUnique.mockImplementationOnce(async () => { lookedUpAfter = answered; return null; });
    app = express();
    app.set('prisma', prisma);
    app.set('smsService', sms);
    app.use(express.json(), (_req, res, next) => { const end = res.end; res.end = (...args) => { answered = true; return end.apply(res, args); }; next(); });
    app.use('/api/auth', require('../routes/authRoutes'));
    expect((await ask({ channel: 'email', email: 'person@example.test' })).status).toBe(202);
    await new Promise((resolve) => { setTimeout(resolve, 100); });
    expect(lookedUpAfter).toBe(true);
});

test('one address gets twenty requests in fifteen minutes, on top of the login limiter', async () => {
    const from = address();
    const statuses = [];
    for (let i = 0; i < 21; i += 1) statuses.push((await ask({ channel: 'email', email: `person${i}@example.test` }, from)).status);
    expect(statuses).toEqual([...Array(20).fill(202), 429]);
    expect((await ask({ channel: 'email', email: 'person@example.test' })).status).toBe(202);
    expect(AUTH_CREDENTIAL_ROUTES).toEqual(expect.arrayContaining([['post', '/password-reset'], ['post', '/password-reset/confirm']]));
});

test('a refusal names the setting that is wrong', () => {
    delete process.env.PUBLIC_APP_URL;
    expect(resolvePublicAppOrigin()).toMatchObject({ ok: false, reason: 'MISSING', message: expect.stringContaining('PUBLIC_APP_URL') });
    expect(resolveOrigin('ADMIN_PORTAL_URL').message).toContain('ADMIN_PORTAL_URL');
});
