// The System page's counts, run against the real database: every column and
// every status they ask for must exist (a stub would accept any word).
const { PrismaClient } = require('@prisma/client');
const express = require('express');
const request = require('supertest');
const { seedUser } = require('./helpers/factories');

const url = process.env.TEST_DATABASE_URL;
const run = url ? describe : describe.skip;

run('System page reads (real database)', () => {
    let prisma, app, admin;

    beforeAll(async () => {
        process.env.DATABASE_URL = url;
        prisma = new PrismaClient({ datasources: { db: { url } } });
        admin = await seedUser(prisma, { role: 'ADMIN' });
        const { requireEffectivePermission, requireEffectiveAdminRole } = require('../middleware/requireEffectivePermission');
        const { createSystemView } = require('../src/observability/systemView');
        const { createAttention } = require('../src/observability/attention');
        app = express();
        app.set('prisma', prisma);
        app.use((req, _res, next) => { req.user = { id: admin.id, role: 'ADMIN' }; next(); });
        app.get('/overview', requireEffectivePermission('reports.view'), createSystemView().getOverview);
        app.get('/attention', requireEffectiveAdminRole(), createAttention().getAttention);
    });

    afterAll(async () => {
        if (admin) await prisma.user.delete({ where: { id: admin.id } }).catch(() => {});
        if (prisma) await prisma.$disconnect();
    });

    test('every activity count, the size and the queue answer with a number', async () => {
        const { body } = await request(app).get('/overview').expect(200);
        expect(body.data.database).toMatchObject({ reachable: true, details: { reason: null, value: { sizeBytes: expect.any(Number), connections: expect.any(Number), maxConnections: expect.any(Number) } } });
        expect(body.data.queue).toMatchObject({ reason: null, value: { waiting: expect.any(Number), failedLastDay: expect.any(Number) } });
        const items = body.data.activity.value.items;
        expect(items.map((item) => [item.key, item.reason, typeof item.today, typeof item.yesterdayByNow]))
            .toEqual(['orders', 'bookings', 'rides', 'chats', 'signUps'].map((key) => [key, null, 'number', 'number']));
        expect(items.find((item) => item.key === 'signUps').today).toBeGreaterThanOrEqual(1);
    });

    test('every queue answers with a number', async () => {
        const { body } = await request(app).get('/attention').expect(200);
        const unread = body.data.items.filter((item) => typeof item.count !== 'number').map((item) => item.key);
        // Reports arrive with their own change; until then the queue says it is not here.
        expect(unread).toEqual(prisma.contentReport ? [] : ['reports']);
    });
});
