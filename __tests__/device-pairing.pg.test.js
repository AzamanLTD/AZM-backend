/**
 * Phone pairing on real PostgreSQL through the real router (2026-12-08).
 *
 * WHAT THIS PROVES
 *   • the portal (devices.manage) shows a code; only its hash is stored;
 *   • a staff member of the same business claims it once; the portal hears
 *     device_paired; the answer carries the staff member's permissions;
 *     someone from another business, a used code and an expired code are
 *     refused;
 *   • what the paired phone scans reaches only the portal user who paired it
 *     (device_scan), is counted but not stored, and is refused once ended;
 *   • the portal lists and ends its own pairings, never another business's;
 *     the phone can end its own; a new pairing ends the phone's old one;
 *   • a waiter without devices.manage cannot show a code.
 */
const request = require('supertest');
const express = require('express');

jest.mock('../middleware/authMiddleware', () => ({
    protect: (req, _res, next) => {
        req.user = { id: Number(req.headers['x-test-user']) };
        next();
    },
    adminOnly: (_req, _res, next) => next(),
}));
jest.mock('../middleware/banGuardMiddleware', () => {
    const actual = jest.requireActual('../middleware/banGuardMiddleware');
    return {
        ...actual,
        protectActive: (req, _res, next) => {
            req.user = { id: Number(req.headers['x-test-user']) };
            next();
        },
    };
});

const { PrismaClient } = require('@prisma/client');
const routes = require('../routes/devicePairingRoutes');
const { hash } = require('../services/devicePairingService');
const { EMPLOYEE_ROLE_TEMPLATES } = require('../config/permissionTemplates');

const url = process.env.TEST_DATABASE_URL;
if (!url) console.warn('[device-pairing] TEST_DATABASE_URL not set — skipping.');
const run = url ? describe : describe.skip;

run('phone pairing (real PostgreSQL)', () => {
    let db;
    let app;
    let seq = 0;
    const sent = [];
    const NAME = 'DevicePairing Test';
    const USER = 'dpair-user';

    beforeAll(() => {
        db = new PrismaClient();
        app = express();
        app.use(express.json());
        app.set('prisma', db);
        app.set('io', { to: (room) => ({ emit: (event, payload) => sent.push({ room, event, payload }) }) });
        app.use('/api/devices', routes);
    });
    afterAll(async () => {
        await cleanup();
        await db.$disconnect();
    });

    async function cleanup() {
        sent.length = 0;
        const profiles = await db.businessProfile.findMany({ where: { businessName: { startsWith: NAME } }, select: { id: true } });
        const ids = profiles.map((p) => p.id);
        if (ids.length) {
            await db.devicePairing.deleteMany({ where: { businessProfileId: { in: ids } } });
            await db.businessEmployee.deleteMany({ where: { businessProfileId: { in: ids } } });
        }
        await db.businessProfile.deleteMany({ where: { businessName: { startsWith: NAME } } });
        await db.user.deleteMany({ where: { username: { startsWith: USER } } });
    }
    beforeEach(cleanup);

    async function seedUser(tag) {
        seq += 1;
        const stamp = `${Date.now()}-${seq}`;
        return db.user.create({
            data: {
                username: `${USER}-${tag}${stamp}`,
                email: `dpair-${tag}${stamp}@t.test`,
                password: 'x',
                azamanId: `AZM-${String(700000000 + (Date.now() % 100000000) + seq).slice(-9)}`,
            },
        });
    }

    async function seedBusiness() {
        seq += 1;
        const owner = await seedUser('o');
        const profile = await db.businessProfile.create({
            data: {
                userId: owner.id,
                businessName: `${NAME} ${Date.now()}-${seq}`,
                bizId: `BIZ-DPR-${seq}-${String(Date.now()).slice(-6)}`,
                category: 'FOOD_BEVERAGE',
                kybStatus: 'VERIFIED',
                isVerified: true,
            },
        });
        const waiter = await employ(profile, 'WAITER');
        const manager = await employ(profile, 'MANAGER');
        return { owner, profile, waiter, manager };
    }

    async function employ(profile, role) {
        const user = await seedUser(role.toLowerCase());
        await db.businessEmployee.create({
            data: { businessProfileId: profile.id, userId: user.id, role, permissions: EMPLOYEE_ROLE_TEMPLATES[role].permissions },
        });
        return user;
    }

    const as = (user) => ({ 'x-test-user': String(user.id) });
    const start = (user, label = 'Front counter') => request(app).post('/api/devices/pairings').set(as(user)).send({ label });
    const claim = (user, code) => request(app).post('/api/devices/pairings/claim').set(as(user)).send({ code, deviceName: 'Pixel 7' });

    test('show a code, a staff phone claims it once, scans reach the portal user only', async () => {
        const b = await seedBusiness();
        const s = await start(b.manager);
        expect(s.status).toBe(201);
        expect(s.body.qr).toMatch(/^azaman:\/\/pair\/[A-Za-z0-9_-]{43}$/);
        expect(s.body.pairing).toMatchObject({ status: 'PENDING', label: 'Front counter' });
        const row = await db.devicePairing.findUnique({ where: { id: s.body.pairing.id } });
        const token = s.body.qr.split('/').pop();
        expect(row.tokenHash).toBe(hash(token));
        expect(JSON.stringify(row)).not.toContain(token);

        const c = await claim(b.waiter, s.body.qr);
        expect(c.status).toBe(200);
        expect(c.body.pairing).toMatchObject({ status: 'PAIRED', deviceName: 'Pixel 7', staffUserId: b.waiter.id });
        expect(c.body.permissions).toEqual(expect.arrayContaining(EMPLOYEE_ROLE_TEMPLATES.WAITER.permissions));
        expect(c.body.business).toEqual({ id: b.profile.id, name: b.profile.businessName });
        const hours = (new Date(c.body.pairing.endsAt) - new Date(c.body.pairing.pairedAt)) / 3600000;
        expect(hours).toBe(8);
        expect(sent).toEqual([expect.objectContaining({ room: `user_${b.manager.id}`, event: 'device_paired' })]);

        // Used once only.
        const again = await claim(b.manager, s.body.qr);
        expect(again.status).toBe(404);
        expect(again.body.code).toBe('PAIRING_NOT_FOUND');

        const me = await request(app).get('/api/devices/pairings/me').set(as(b.waiter));
        expect(me.body.pairing).toMatchObject({ id: s.body.pairing.id, business: { id: b.profile.id } });

        sent.length = 0;
        const scan = await request(app).post(`/api/devices/pairings/${s.body.pairing.id}/scan`).set(as(b.waiter)).send({ kind: 'barcode', value: '6034000123456' });
        expect(scan.status).toBe(200);
        expect(sent).toEqual([{
            room: `user_${b.manager.id}`,
            event: 'device_scan',
            payload: expect.objectContaining({ kind: 'BARCODE', value: '6034000123456', staffUserId: b.waiter.id, label: 'Front counter' }),
        }]);
        const after = await db.devicePairing.findUnique({ where: { id: s.body.pairing.id } });
        expect(after.scanCount).toBe(1);
        expect(JSON.stringify(after)).not.toContain('6034000123456');

        // Someone else cannot scan through this pairing.
        const stranger = await request(app).post(`/api/devices/pairings/${s.body.pairing.id}/scan`).set(as(b.manager)).send({ kind: 'QR', value: 'x' });
        expect(stranger.status).toBe(404);
        const bad = await request(app).post(`/api/devices/pairings/${s.body.pairing.id}/scan`).set(as(b.waiter)).send({ kind: 'NFC', value: 'x' });
        expect(bad.body.code).toBe('INVALID_SCAN');
    });

    test('refusals: another business, an expired code, not a code, no right to show one', async () => {
        const b = await seedBusiness();
        const other = await seedBusiness();
        const s = await start(b.owner);
        const foreign = await claim(other.waiter, s.body.qr);
        expect(foreign.status).toBe(403);
        expect(foreign.body.code).toBe('NOT_STAFF_HERE');
        const outsider = await seedUser('x');
        expect((await claim(outsider, s.body.qr)).body.code).toBe('NOT_STAFF_HERE');

        await db.devicePairing.update({ where: { id: s.body.pairing.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
        const late = await claim(b.waiter, s.body.qr);
        expect(late.status).toBe(410);
        expect(late.body.code).toBe('PAIRING_EXPIRED');

        expect((await claim(b.waiter, 'https://example.com/x')).body.code).toBe('NOT_A_PAIRING_CODE');

        const waiterTries = await start(b.waiter);
        expect(waiterTries.status).toBe(403);
    });

    test('the portal lists and ends its own pairings; the phone ends its own; a new pairing replaces the old', async () => {
        const b = await seedBusiness();
        const other = await seedBusiness();
        const one = await start(b.manager, 'Till 1');
        await claim(b.waiter, one.body.qr);
        const waiting = await start(b.manager, 'Till 2');

        const list = await request(app).get('/api/devices/pairings').set(as(b.owner));
        expect(list.body.pairings.map((p) => [p.label, p.status]).sort()).toEqual([['Till 1', 'PAIRED'], ['Till 2', 'PENDING']]);
        expect(list.body.pairings.find((p) => p.label === 'Till 1').staffName).toMatch(/^dpair-user-waiter/);

        // Another business cannot see or end it.
        expect((await request(app).get('/api/devices/pairings').set(as(other.owner))).body.pairings).toEqual([]);
        const foreignEnd = await request(app).post(`/api/devices/pairings/${one.body.pairing.id}/end`).set(as(other.owner));
        expect(foreignEnd.status).toBe(404);

        // Pairing the same phone again ends the first.
        await claim(b.waiter, waiting.body.qr);
        const first = await db.devicePairing.findUnique({ where: { id: one.body.pairing.id } });
        expect(first.status).toBe('ENDED');
        const ended = await request(app).post(`/api/devices/pairings/${one.body.pairing.id}/scan`).set(as(b.waiter)).send({ kind: 'QR', value: 'AZM-PAY-1' });
        expect(ended.body.code).toBe('PAIRING_ENDED');

        sent.length = 0;
        const end = await request(app).post(`/api/devices/pairings/${waiting.body.pairing.id}/end`).set(as(b.owner));
        expect(end.body.pairing.status).toBe('ENDED');
        expect(sent.map((e) => [e.room, e.event])).toEqual([
            [`user_${b.manager.id}`, 'device_ended'],
            [`user_${b.waiter.id}`, 'device_ended'],
        ]);
        expect((await request(app).get('/api/devices/pairings/me').set(as(b.waiter))).body.pairing).toBeNull();

        // The phone ends its own.
        const three = await start(b.manager, 'Till 3');
        await claim(b.waiter, three.body.qr);
        const leave = await request(app).post(`/api/devices/pairings/${three.body.pairing.id}/leave`).set(as(b.waiter));
        expect(leave.body.pairing.status).toBe('ENDED');
        const notMine = await request(app).post(`/api/devices/pairings/${three.body.pairing.id}/leave`).set(as(b.manager));
        expect(notMine.status).toBe(404);
    });
});
