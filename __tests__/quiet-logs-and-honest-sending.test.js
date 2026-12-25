'use strict';

// What goes into the logs, and what the server claims to have sent.

const express = require('express');
const request = require('supertest');

const lines = [];
const mockSay = (...args) => { lines.push(JSON.stringify(args)); };
jest.mock('../src/config/logger', () => ({ info: (...a) => mockSay(...a), warn: (...a) => mockSay(...a), error: (...a) => mockSay(...a), debug: () => {}, child: () => ({}) }));

const ENV = { ...process.env };
beforeEach(() => { lines.length = 0; });
afterEach(() => { process.env = { ...ENV }; delete global.fetch; jest.resetModules(); });

const email = (env = {}) => {
    process.env = { ...ENV, RESEND_API_KEY: '', SENDGRID_API_KEY: '', ...env };
    jest.resetModules();
    return require('../services/emailService');
};
const LETTER = { to: 'efua.mensah@example.com', subject: 'Choose a new password', text: 'Open https://app.example/reset#SECRET-LINK' };

describe('email', () => {
    test('without a provider the live server says it did not send, and logs neither the words nor the address', async () => {
        const done = await email({ NODE_ENV: 'production' }).send(LETTER);
        expect(done).toEqual({ success: false, provider: 'mock' });
        expect(lines.join()).not.toMatch(/SECRET-LINK|efua\.mensah|Choose a new password/);
        expect(lines.join()).toContain('e…@example.com');
    });
    test('a sent email leaves only a masked address', async () => {
        global.fetch = jest.fn(async () => ({ ok: true, json: async () => ({ id: 'm-1' }) }));
        expect(await email({ RESEND_API_KEY: 'k' }).send(LETTER)).toMatchObject({ success: true, messageId: 'm-1' });
        expect(lines.join()).toContain('m-1');
        expect(lines.join()).not.toMatch(/efua\.mensah|SECRET-LINK|Choose a new password/);
    });
    test('a refusal that repeats the address does not carry it on', async () => {
        global.fetch = jest.fn(async () => ({ ok: false, status: 422, text: async () => '{"message":"cannot send to efua.mensah@example.com"}' }));
        await expect(email({ RESEND_API_KEY: 'k' }).send(LETTER)).rejects.toThrow('cannot send to e…@example.com');
        expect(lines.join()).not.toContain('efua.mensah');
    });
});

describe('messages from a business’s own account', () => {
    test('are refused, never written down as sent', async () => {
        const messages = require('../services/messagingChannels');
        expect(messages.OPEN).toBe(false);
        await expect(messages.sendSMS('b', '+233200000000', 'Hi')).rejects.toMatchObject({ code: 'MESSAGES_NOT_OPEN', status: 503 });
        await expect(messages.sendWhatsApp('b', '+233200000000', 'Hi')).rejects.toMatchObject({ code: 'MESSAGES_NOT_OPEN' });
        expect(await messages.notifyOrderReady('b', '+233200000000', 'AZM-1')).toEqual({ sent: 0, channels: [] });
        expect(lines.join()).not.toContain('+233200000000');
    });
});

describe('a page from another address', () => {
    const server = () => {
        process.env.CORS_ORIGINS = 'https://portal.example';
        jest.resetModules();
        const app = express();
        require('../src/middleware/appMiddleware').configureMiddleware(app, { IS_PRODUCTION: true });
        const reached = jest.fn((req, res) => res.json({ success: true }));
        app.use(reached);
        app.use((err, req, res, next) => { void next; res.status(500).json({ err: err.message }); });
        return { app, reached };
    };
    const https = (r) => r.set('x-forwarded-proto', 'https');

    test('is refused with 403 and reaches nothing', async () => {
        const { app, reached } = server();
        const res = await https(request(app).get('/api/x')).set('Origin', 'https://other.example');
        expect(res.status).toBe(403);
        expect(res.body.code).toBe('ORIGIN_NOT_ALLOWED');
        expect(res.headers['access-control-allow-origin']).toBeUndefined();
        expect((await https(request(app).options('/api/x')).set('Origin', 'https://other.example')).status).toBe(403);
        expect(reached).not.toHaveBeenCalled();
    });
    test('a listed page and the app, which sends no address, go on', async () => {
        const { app } = server();
        const listed = await https(request(app).get('/api/x')).set('Origin', 'https://portal.example');
        expect(listed.status).toBe(200);
        expect(listed.headers['access-control-allow-origin']).toBe('https://portal.example');
        expect((await https(request(app).get('/api/x'))).status).toBe(200);
    });
});
