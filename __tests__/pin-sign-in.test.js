// =============================================================================
// PIN sign-in without a database: what is refused before anything is looked up,
// the limit for each address, and that a server without the table still signs in.
// =============================================================================
'use strict';

const mockEmail = { provider: 'resend', send: jest.fn(async () => ({ success: true })) };
jest.mock('../services/emailService', () => mockEmail);

const express = require('express');
const request = require('supertest');
const { AUTH_CREDENTIAL_ROUTES } = require('../src/routes');
const { rememberPhone, followSession, knownPhones, MAX_PHONES } = require('../services/signIn/trustedDevices');

const saved = process.env.PUBLIC_APP_URL;
let prisma;
let app;
beforeEach(() => {
    process.env.PUBLIC_APP_URL = 'https://app.test';
    process.env.PIN_SIGN_IN_OPEN = 'true';
    mockEmail.provider = 'resend';
    prisma = { trustedDevice: { findUnique: jest.fn(async () => null) }, user: { findUnique: jest.fn(async () => null) } };
    app = express();
    app.set('trust proxy', true);
    app.set('prisma', prisma);
    app.use(express.json());
    app.use('/api/auth', require('../routes/authRoutes'));
});
afterAll(() => { delete process.env.PIN_SIGN_IN_OPEN; if (saved === undefined) delete process.env.PUBLIC_APP_URL; else process.env.PUBLIC_APP_URL = saved; });

let last = 0;
const address = () => { last += 1; return `203.0.113.${last}`; };
const post = (path, body, from = address()) => request(app).post(path).set('X-Forwarded-For', from).send(body);

test('nobody signs in with a PIN until that is opened, and a phone can always be forgotten', async () => {
    delete process.env.PIN_SIGN_IN_OPEN;
    for (const path of ['/api/auth/pin-signin', '/api/auth/new-phone', '/api/auth/new-phone/confirm']) {
        const res = await post(path, { device: 'A'.repeat(43), pin: '2749', email: 'person@example.test' });
        expect([res.status, res.body.code]).toEqual([404, 'PIN_SIGN_IN_NOT_OPEN']);
    }
    expect(prisma.trustedDevice.findUnique).not.toHaveBeenCalled();
    expect(mockEmail.send).not.toHaveBeenCalled();
    expect((await post('/api/auth/pin-signin/forget', {})).status).toBe(200);
});

test('what is not a PIN or an address is refused before anything is read', async () => {
    for (const pin of [undefined, 2749, '274', '27491', 'abcd']) {
        expect((await post('/api/auth/pin-signin', { device: 'A'.repeat(43), pin })).body.code).toBe('PIN_FORMAT_INVALID');
        expect((await post('/api/auth/new-phone', { email: 'person@example.test', pin })).body.code).toBe('PIN_FORMAT_INVALID');
    }
    expect((await post('/api/auth/new-phone', { email: { contains: '@' }, pin: '2749' })).body.code).toBe('EMAIL_REQUIRED');
    expect(prisma.trustedDevice.findUnique).not.toHaveBeenCalled();
    expect(prisma.user.findUnique).not.toHaveBeenCalled();
});

test('a server that cannot send email says so and names the other way', async () => {
    mockEmail.provider = 'mock';
    const res = await post('/api/auth/new-phone', { email: 'person@example.test', pin: '2749' });
    expect([res.status, res.body.code]).toEqual([503, 'EMAIL_UNAVAILABLE']);
    expect(res.body.message).toContain('Google or Apple');
    expect(prisma.user.findUnique).not.toHaveBeenCalled();
});

test('one address gets thirty refused tries in fifteen minutes, on top of the sign-in limit', async () => {
    const from = address();
    const statuses = [];
    for (let i = 0; i < 31; i += 1) statuses.push((await post('/api/auth/pin-signin', { device: 'A'.repeat(43), pin: '2749' }, from)).status);
    expect(statuses).toEqual([...Array(30).fill(401), 429]);
    expect(AUTH_CREDENTIAL_ROUTES).toEqual(expect.arrayContaining([['post', '/pin-signin'], ['post', '/new-phone'], ['post', '/new-phone/confirm']]));
});

test('a server without the table signs people in and refreshes all the same', async () => {
    const missing = Object.assign(new Error('no such table'), { code: 'P2021' });
    const broken = new Proxy({}, { get: () => async () => { throw missing; } });
    const db = {
        trustedDevice: broken, user: { findUnique: async () => ({ password: 'x' }) },
        ...Object.fromEntries(['azamanTeamRole', 'businessProfile', 'businessEmployee', 'supportAgent'].map((t) => [t, { findFirst: async () => null }])),
    };
    const req = { body: { rememberDevice: true }, headers: {}, app: { get: () => db } };
    expect(await rememberPhone(req, { id: 1, role: 'USER', password: 'x' }, 'refresh')).toEqual({});
    await expect(followSession(db, 1, 'before', 'after')).resolves.toBeUndefined();
    expect(await knownPhones(db, 1)).toBeNull();
    expect(MAX_PHONES).toBe(10);
});
