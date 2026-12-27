// One address can make 40 accounts in an hour. Whoever already has an account
// never meets this limit: it is asked for only where one is about to be made.
'use strict';

const express = require('express');
const request = require('supertest');
const { mayMakeAccount, __hitsForTest } = require('../middleware/rateLimitMiddleware');

const app = express();
app.set('trust proxy', true);
const made = [];
app.post('/make', async (req, res) => {
    if (!await mayMakeAccount(req, res)) return undefined;
    made.push(req.ip);
    return res.status(201).json({ success: true });
});
const make = (from) => request(app).post('/make').set('X-Forwarded-For', from);

test('the forty-first is asked to wait and is not made; another address is not held back', async () => {
    for (let i = 0; i < 40; i += 1) expect((await make('203.0.113.7')).status).toBe(201);
    const refused = await make('203.0.113.7');
    expect(refused.status).toBe(429);
    expect(refused.body.message).toMatch(/try again in an hour/);
    expect(made).toHaveLength(40);
    expect((await make('203.0.113.8')).status).toBe(201);
    expect(await __hitsForTest('newAccount', '203.0.113.8')).toBe(1);
});

test('both places that make an account ask first', () => {
    const { readFileSync } = require('fs');
    for (const file of ['authController', 'ssoController']) {
        const code = readFileSync(require.resolve(`../controllers/${file}`), 'utf8');
        const asked = code.indexOf('await mayMakeAccount(req, res)');
        expect(asked).toBeGreaterThan(0);
        expect(code.indexOf('prisma.user.create(', asked)).toBeGreaterThan(asked);
    }
});
