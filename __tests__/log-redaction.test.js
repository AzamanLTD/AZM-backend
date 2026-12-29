'use strict';

// What the live server writes down. The real logger and the real access log run
// in a process of their own, with the live settings, and what they print is read.

const { spawnSync } = require('child_process');
const path = require('path');

const run = (code) => {
    const done = spawnSync(process.execPath, ['-e', code], {
        cwd: path.join(__dirname, '..'),
        env: { ...process.env, NODE_ENV: 'production', LOG_LEVEL: 'info', CORS_ORIGINS: 'https://portal.example' },
        encoding: 'utf8',
        timeout: 60000,
    });
    if (done.status !== 0) throw new Error(done.stderr);
    return done.stdout;
};

const SECRETS = {
    pass: 'AZEVENT1.private-test-pass', entryDigest: 'private-pass-digest',
    password: 'pass*word-1', token: 'token-1', refreshToken: 'refresh-1', accessToken: 'access-1', idToken: 'id-1',
    fcmToken: 'push-1', phone: '+233200000001', phoneNumber: '+233200000002', email: 'efua.mensah@example.com',
};

test('sign-in tokens, phone numbers and email addresses are hidden wherever an entry holds them', () => {
    const out = run(`const l=require('./src/config/logger');const s=${JSON.stringify(SECRETS)};
        l.info({req:{body:s}},'request'); l.info(s,'top'); l.info({user:s},'one down'); l.info({userId:7,note:'kept'},'plain');`);
    expect(out).toContain('one down');
    expect(out).toContain('"userId":7,"note":"kept"');
    for (const value of Object.values(SECRETS)) expect(out).not.toContain(value);
});

test('a phone number or email address that was masked first stays readable', () => {
    const out = run("require('./src/config/logger').info({phone:'+233*****01',user:{email:'e…@example.com'}},'sent')");
    expect(out).toContain('+233*****01');
    expect(out).toContain('e…@example.com');
});

test('the access log keeps the address of a request, not the values that open something', () => {
    const out = run(`const express=require('express'),request=require('supertest');
        const app=express();
        require('./src/middleware/appMiddleware').configureMiddleware(app,{IS_PRODUCTION:true});
        app.use((req,res)=>res.json({ok:true}));
        request(app).get('/api/papers/open/paper.jpg?t=SEAL-1&limit=20&phone=%2B233200000001').set('x-forwarded-proto','https')
            .then(()=>setTimeout(()=>process.exit(0),100));`);
    expect(out).toContain('/api/papers/open/paper.jpg?t=-&limit=20&phone=-');
    expect(out).not.toMatch(/SEAL-1|233200000001/);
});

test('a message from the USDC provider is not written down', async () => {
    jest.resetModules();
    const said = [];
    const say = (...args) => said.push(JSON.stringify(args));
    jest.doMock('../src/config/logger', () => ({ info: say, warn: say, error: say, debug: say }));
    const { tatumCryptoWebhook } = require('../controllers/depositController');
    const secret = process.env.TATUM_WEBHOOK_SECRET;
    delete process.env.TATUM_WEBHOOK_SECRET;
    const res = { status: jest.fn(() => res), json: jest.fn(() => res) };
    try {
        await tatumCryptoWebhook({ body: { address: '0xSOMEBODY', amount: '25' }, headers: {}, app: { get: () => null } }, res);
    } finally {
        if (secret !== undefined) process.env.TATUM_WEBHOOK_SECRET = secret;
    }
    expect(res.status).toHaveBeenCalledWith(503);
    expect(said.join()).not.toContain('0xSOMEBODY');
});

test('a failed database call is written with its name, reason and stack, never with the values it held', () => {
    const out = run(`const l=require('./src/config/logger');
        const { Prisma } = require('@prisma/client');
        const text = '\\nInvalid \`prisma.user.update()\` invocation:\\n\\n{\\n  where: {\\n    id: 2,\\n    password: "$2a$12$hash-of-somebody",\\n    email: "efua.mensah@example.com",\\n+   googleId: String\\n  }\\n}\\n\\nArgument \`googleId\` must not be null.';
        const err = new Prisma.PrismaClientValidationError(text, { clientVersion: 'x' });
        l.error({ err }, 'one'); l.error({ error: err.message, why: err.message }, 'two'); l.error('three ' + err.message); l.error({ err: err.message }, 'four');
        l.info({ note: 'Invalid code' }, 'five');`);
    for (const word of ['one', 'two', 'three', 'four', 'five']) expect(out).toContain(word);
    expect(out).not.toMatch(/hash-of-somebody|efua\.mensah|where:/);
    expect(out.match(/Invalid `prisma\.user\.update\(\)` invocation: Argument `googleId` must not be null\./g).length).toBeGreaterThanOrEqual(5);
    expect(out).toMatch(/\\n\s+at /);
    expect(out).toContain('"note":"Invalid code"');
});
