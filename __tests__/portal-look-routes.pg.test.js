/**
 * The look routes over HTTP, on real PostgreSQL: the permission check, the
 * admin refusal and the error mapping as a request meets them, not as the
 * source reads. (portal-look.unit.test.js checks the pieces; this checks they
 * are wired: a refusal that forgot to stop the request, or an error that lost
 * its status on the way out, fails here.)
 */
const hasDb = !!process.env.TEST_DATABASE_URL;
const describeDb = hasDb ? describe : describe.skip;
if (!hasDb) console.warn('[portal-look-routes] TEST_DATABASE_URL not set — skipping.');

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const LOOK = {
    preset: 'atlantic', accent: '#1f5fd0', paper: 'cool', rail: 'tint', shape: 'soft', backdrop: 'glow', weave: true,
};

describeDb('portal look routes (real PostgreSQL)', () => {
    const express = require('express');
    const request = require('supertest');
    const jwt = require('jsonwebtoken');

    let prisma;
    const made = { users: [], businesses: [] };
    const who = {};
    let biz;

    const uniq = () => `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const user = async (tag, data = {}) => {
        const u = uniq();
        const row = await prisma.user.create({ data: { username: `look_${tag}_${u}`, email: `look_${tag}_${u}@test.local`, password: 'x', ...data } });
        made.users.push(row.id);
        return row;
    };

    beforeAll(async () => {
        process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
        process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-only-secret-for-portal-look';
        const { PrismaClient } = require('@prisma/client');
        prisma = new PrismaClient();

        who.owner = await user('owner');
        who.manager = await user('manager');
        who.waiter = await user('waiter');
        who.admin = await user('admin', { role: 'ADMIN' });
        biz = await prisma.businessProfile.create({ data: { userId: who.owner.id, bizId: `BIZ-${uniq()}`.slice(0, 30), businessName: 'Look Test Kitchen' } });
        made.businesses.push(biz.id);
        await prisma.businessEmployee.create({ data: { businessProfileId: biz.id, userId: who.manager.id, role: 'MANAGER', permissions: ['settings.manage'] } });
        await prisma.businessEmployee.create({ data: { businessProfileId: biz.id, userId: who.waiter.id, role: 'WAITER', permissions: ['restaurant.dinein.manage'] } });
    });

    afterAll(async () => {
        if (!prisma) return;
        const businessProfileId = { in: made.businesses };
        await prisma.businessEmployee.deleteMany({ where: { businessProfileId } });
        await prisma.businessProfile.deleteMany({ where: { id: businessProfileId } });
        await prisma.user.deleteMany({ where: { id: { in: made.users } } });
        await prisma.$disconnect();
    });

    const app = () => {
        const a = express();
        a.set('prisma', prisma);
        a.use(express.json());
        a.use(require('../middleware/adminBusinessScope').adminBusinessScope);
        a.use('/api/business-os', require('../routes/businessOSRoutes'));
        return a;
    };
    const token = (u) => jwt.sign({ id: u.id, role: u.role, tokenVersion: 0 }, process.env.JWT_SECRET);
    const put = (as, body, headers = {}) => request(app()).put('/api/business-os/portal-look')
        .set('Authorization', `Bearer ${token(as)}`).set(headers).send(body);
    const del = (as, headers = {}) => request(app()).delete('/api/business-os/portal-look')
        .set('Authorization', `Bearer ${token(as)}`).set(headers);
    const metaOf = async () => (await prisma.businessProfile.findUnique({ where: { id: biz.id }, select: { businessMeta: true } })).businessMeta;

    test('the owner keeps a look, and it is on the business', async () => {
        const res = await put(who.owner, { look: LOOK });
        expect(res.status).toBe(200);
        expect(res.body).toEqual({ success: true, look: LOOK });
        expect((await metaOf()).portalLook).toEqual(LOOK);
    });

    test('staff who may manage settings may change it; staff who may not are refused and nothing changes', async () => {
        const mine = { ...LOOK, preset: null, accent: '#c8245c' };
        const ok = await put(who.manager, { look: mine });
        expect(ok.status).toBe(200);
        expect((await metaOf()).portalLook).toEqual(mine);

        const refused = await put(who.waiter, { look: LOOK });
        expect(refused.status).toBe(403);
        expect((await metaOf()).portalLook).toEqual(mine);
    });

    test('an Azaman admin looking in is refused, with the reason, and nothing changes', async () => {
        const before = await metaOf();
        const res = await put(who.admin, { look: { ...LOOK, accent: '#000000' } }, { 'x-admin-business-id': biz.id });
        expect(res.status).toBe(403);
        expect(res.body.code).toBe('PORTAL_LOOK_ADMIN_SCOPE');
        expect(await metaOf()).toEqual(before);
        const reset = await del(who.admin, { 'x-admin-business-id': biz.id });
        expect(reset.status).toBe(403);
        expect(await metaOf()).toEqual(before);
    });

    test('a look the portal cannot draw is a 400 with its code, and nothing changes', async () => {
        const before = await metaOf();
        const res = await put(who.owner, { look: { ...LOOK, paper: 'neon' } });
        expect(res.status).toBe(400);
        expect(res.body.code).toBe('PORTAL_LOOK_INVALID');
        expect(await metaOf()).toEqual(before);
    });

    test('settings that are not an object are a 409 with its code, and are left alone', async () => {
        const before = await metaOf();
        await prisma.$executeRaw`UPDATE "BusinessProfile" SET "businessMeta" = '["odd"]'::jsonb WHERE "id" = ${biz.id}`;
        const res = await put(who.owner, { look: LOOK });
        expect(res.status).toBe(409);
        expect(res.body.code).toBe('BUSINESS_META_NOT_OBJECT');
        expect(await metaOf()).toEqual(['odd']);
        await prisma.businessProfile.update({ where: { id: biz.id }, data: { businessMeta: before } });
    });

    test('going back to the starting look removes the look and nothing else', async () => {
        await prisma.businessProfile.update({ where: { id: biz.id }, data: { businessMeta: { keep: 1, portalLook: LOOK } } });
        const res = await del(who.owner);
        expect(res.status).toBe(200);
        expect(res.body).toEqual({ success: true, look: null });
        expect(await metaOf()).toEqual({ keep: 1 });
    });
});
