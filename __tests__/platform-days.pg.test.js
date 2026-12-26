/**
 * The platform day by day, for the first page of the admin portal, on real
 * PostgreSQL: counted from the rows, testing businesses and what was called
 * off left out, every day of the period present.
 */
const { periodOf } = require('../services/platformDays');

const hasDb = !!process.env.TEST_DATABASE_URL;
const describeDb = hasDb ? describe : describe.skip;
if (!hasDb) console.warn('[platform-days] TEST_DATABASE_URL not set — skipping.');

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
// uuid ships as ESM only, which jest does not transform.
jest.mock('uuid', () => ({ v4: () => require('node:crypto').randomUUID() }));

const DAY = 24 * 60 * 60 * 1000;

describe('the period', () => {
    const now = Date.parse('2026-12-26T09:30:00.000Z');
    test('is 14 days up to today, and starts at midnight in Ghana', () => {
        const period = periodOf(undefined, now);
        expect(period.names).toHaveLength(14);
        expect(period.names[0]).toBe('2026-12-13');
        expect(period.names[13]).toBe('2026-12-26');
        expect(period.first.toISOString()).toBe('2026-12-13T00:00:00.000Z');
        // The period before it is as long, so the two can be compared.
        expect(period.before.toISOString()).toBe('2026-11-29T00:00:00.000Z');
    });
    test.each(['0', '91', '1.5', 'week', '-3'])('refuses %s days', (days) => {
        expect(() => periodOf(days, now)).toThrow(expect.objectContaining({ status: 400, code: 'INVALID_PERIOD' }));
    });
});

describeDb('the days (real PostgreSQL)', () => {
    const express = require('express');
    const request = require('supertest');
    const jwt = require('jsonwebtoken');
    const { proofFor } = require('./helpers/adminProof');

    let prisma;
    let app;
    const who = {};
    const made = [];
    const uniq = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

    const ask = (user, query = '') => {
        const call = request(app).get(`/api/admin/platform-days${query}`)
            .set('Authorization', `Bearer ${jwt.sign({ id: user.id, role: user.role, tokenVersion: 0 }, process.env.JWT_SECRET)}`);
        return user.role === 'ADMIN' ? call.set(proofFor(user)) : call;
    };
    const user = (tag, data = {}) => prisma.user.create({ data: { username: `pd_${tag}_${uniq}`, email: `pd_${tag}_${uniq}@test.local`, password: 'x', ...data } });
    const business = async (tag, data) => {
        const row = await prisma.businessProfile.create({ data: { userId: who.owner.id, bizId: `PD-${tag}-${uniq}`.slice(0, 30), businessName: `Pd ${tag} ${uniq}`, ...data } });
        made.push(row.id);
        return row;
    };
    const tab = (businessProfileId, data = {}) => prisma.dineInTab.create({ data: { businessProfileId, guestLabel: 'Ama', ...data } });
    const of = (body, vertical) => body.orders.byVertical.find((v) => v.vertical === vertical);

    beforeAll(async () => {
        process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
        process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-only-secret-for-platform-days';
        const { PrismaClient } = require('@prisma/client');
        prisma = new PrismaClient();
        who.admin = await user('admin', { role: 'ADMIN' });
        who.owner = await user('owner');
        who.person = await user('person');
        app = express();
        app.set('prisma', prisma);
        app.use(express.json());
        app.use('/api/admin', require('../routes/adminRoutes'));
    }, 60000);

    afterAll(async () => {
        if (!prisma) return;
        await prisma.dineInTab.deleteMany({ where: { businessProfileId: { in: made } } });
        await prisma.businessProfile.updateMany({ where: { id: { in: made } }, data: { isSuspended: true } });
        await prisma.$disconnect();
    });

    test('an ordinary person is refused, and so is a period that is none', async () => {
        expect((await ask(who.person)).status).toBe(403);
        expect((await request(app).get('/api/admin/platform-days')).status).toBe(401);
        const res = await ask(who.admin, '?days=400');
        expect(res.status).toBe(400);
        expect(res.body.code).toBe('INVALID_PERIOD');
    });

    test('a new person, a new business and its orders are counted on their day', async () => {
        const before = (await ask(who.admin)).body;
        expect(before.success).toBe(true);
        expect(before.days).toHaveLength(14);

        await user('fresh', { lastSeenAt: new Date() });
        await user('older', { createdAt: new Date(Date.now() - 3 * DAY) });
        const eat = await business('EAT', { category: 'FOOD_BEVERAGE' });
        const testing = await business('TEST', { category: 'FOOD_BEVERAGE', isTesting: true });
        await tab(eat.id);
        await tab(eat.id, { openedAt: new Date(Date.now() - 2 * DAY) });
        // Called off, from a testing business, or before the period: not in it.
        await tab(eat.id, { status: 'CANCELLED' });
        await tab(testing.id);
        await tab(eat.id, { openedAt: new Date(Date.now() - 16 * DAY) });

        const after = (await ask(who.admin)).body;
        const more = (pick) => pick(after) - pick(before);
        expect(more((b) => b.people.total)).toBe(2);
        expect(more((b) => b.people.joined[13])).toBe(1);
        expect(more((b) => b.people.joined[10])).toBe(1);
        expect(more((b) => b.people.joinedTotal)).toBe(2);
        expect(more((b) => b.people.seenToday)).toBe(1);
        expect(more((b) => b.businesses.total)).toBe(1);
        expect(more((b) => b.orders.total)).toBe(2);
        expect(more((b) => b.orders.before)).toBe(1);
        expect(more((b) => b.orders.byDay[13])).toBe(1);
        expect(more((b) => b.orders.byDay[11])).toBe(1);
        expect(more((b) => of(b, 'EAT').total)).toBe(2);
        expect(after.orders.byVertical.map((v) => v.vertical)).toEqual(['EAT', 'SHOP', 'STAY', 'RIDE', 'FUEL']);
        // The verticals add up to the whole, day by day.
        after.days.forEach((_, i) => expect(after.orders.byVertical.reduce((n, v) => n + v.byDay[i], 0)).toBe(after.orders.byDay[i]));
    });
});
