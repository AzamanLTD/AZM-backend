// The current password is checked before a new one is chosen, and cannot be
// guessed through either page that asks for it. The real routes and limiter.
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';

const express = require('express');
const request = require('supertest');
const bcrypt = require('bcryptjs');

jest.mock('../src/config/logger', () => ({
    info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(),
}));
jest.mock('../middleware/authMiddleware', () => ({
    protect: (req, _res, next) => { req.user = { id: Number(req.headers['x-user']) || 1 }; next(); },
}));

const securityRoutes = require('../routes/securityRoutes');

let app;
let row;
beforeEach(async () => {
    row = { password: await bcrypt.hash('right-password', 4) };
    app = express();
    app.use(express.json());
    app.set('prisma', { user: { findUnique: jest.fn(async () => row) } });
    app.use('/api/security', securityRoutes);
});

const verify = (user, currentPassword) =>
    request(app).post('/api/security/password/verify').set('x-user', String(user)).send({ currentPassword });

test('says whether the password is right, and gives nothing else', async () => {
    const right = await verify(11, 'right-password');
    expect(right.status).toBe(200);
    expect(right.body).toEqual({ success: true });

    const wrong = await verify(11, 'wrong-password');
    // Not 401: that would make the app think the session is over.
    expect(wrong.status).toBe(400);
    expect(wrong.body.code).toBe('PASSWORD_INCORRECT');
});

test.each([[undefined], [''], [12345678], [{ $ne: null }], ['x'.repeat(1025)]])('%p is not a password', async (value) => {
    const res = await verify(12, value);
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('PASSWORD_REQUIRED');
});

test('an account without a password is told so', async () => {
    row = { password: '' };
    expect((await verify(13, 'anything-long')).body.code).toBe('PASSWORD_NOT_SET');
});

test('eight wrong tries close both ways of asking, for that person only', async () => {
    for (let i = 0; i < 4; i += 1) {
        expect((await verify(14, `wrong-${i}`)).status).toBe(400);
        const change = await request(app).post('/api/security/change-password').set('x-user', '14')
            .send({ currentPassword: `wrong-${i}`, newPassword: 'another-password' });
        expect(change.status).toBe(401);
        expect(change.body.code).toBe('PASSWORD_INCORRECT');
    }
    expect((await verify(14, 'right-password')).status).toBe(429);
    const change = await request(app).post('/api/security/change-password').set('x-user', '14')
        .send({ currentPassword: 'right-password', newPassword: 'another-password' });
    expect(change.status).toBe(429);
    expect((await verify(15, 'right-password')).status).toBe(200);
});

test('right answers never use the budget up', async () => {
    for (let i = 0; i < 12; i += 1) expect((await verify(16, 'right-password')).status).toBe(200);
});
