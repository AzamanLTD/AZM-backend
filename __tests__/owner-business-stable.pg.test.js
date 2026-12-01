'use strict';

// =============================================================================
// An owner of several businesses stays on the same one, on real PostgreSQL.
//
// owner-business-stable.test.js proves every lookup with a stand-in that
// reads rows in table order. Here the rows are real: the owner's businesses
// are stored newest first, so the table's own order is not their age, and
// every lookup must still answer the oldest, before and after a write to
// each of them. The portal writes (PATCH /overbooking, /pause) go through
// the real router and must all land on that same business.
// =============================================================================

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-only-secret-for-owner-business-pg';
const express = require('express');
const jwt = require('jsonwebtoken');
const request = require('supertest');
const { seedUser } = require('./helpers/factories');

const url = process.env.TEST_DATABASE_URL;
const run = url ? describe : describe.skip;

run('an owner of several businesses (PostgreSQL)', () => {
    let prisma;

    beforeAll(() => {
        process.env.DATABASE_URL = url;
        process.env.NODE_ENV = 'test';
        const { PrismaClient } = require('@prisma/client');
        prisma = new PrismaClient();
    });
    afterAll(async () => { await prisma?.$disconnect(); });
    afterEach(async () => {
        await prisma.$executeRawUnsafe('TRUNCATE TABLE "User", "AuditLog", "SystemProfitFees", "AdminProfitLog" RESTART IDENTITY CASCADE');
    }, 20000);

    let seq = 0;
    const business = (owner, name, createdAt) => prisma.businessProfile.create({
        data: {
            userId: owner.id,
            businessName: name,
            bizId: `BIZ-OWN-${Date.now()}-${++seq}`,
            category: 'FREELANCE_SERVICES',
            kybStatus: 'VERIFIED',
            isVerified: true,
            createdAt,
        },
    });

    async function threeBusinesses() {
        const owner = await seedUser(prisma);
        // Stored newest first: the table's order is not their age.
        const third = await business(owner, 'Third', new Date('2026-03-01T00:00:00Z'));
        const second = await business(owner, 'Second', new Date('2026-02-01T00:00:00Z'));
        const oldest = await business(owner, 'Oldest', new Date('2026-01-01T00:00:00Z'));
        return { owner, oldest, second, third };
    }

    const answers = async (owner) => {
        const { findOwnedBusiness } = require('../services/ownedBusiness');
        const { resolveBusinessContext } = require('../middleware/requirePermission');
        const { resolveBusinessActor } = require('../services/businessActor');
        const { runWithRequestContext } = require('../utils/requestContext');
        const { PayrollService } = require('../services/businessOS/payrollService');
        const businessService = require('../services/businessService');
        return {
            ownedBusiness: (await findOwnedBusiness(prisma, owner.id, { select: { id: true } })).id,
            resolveBusinessContext: (await resolveBusinessContext(prisma, { id: owner.id })).businessProfileId,
            resolveBusinessActor: (await resolveBusinessActor(prisma, { id: owner.id })).businessProfileId,
            payroll: await runWithRequestContext({ user: { id: owner.id } }, () => new PayrollService(prisma)._resolveCallerBusinessProfileId()),
            getBusinessProfile: (await businessService.getBusinessProfile(prisma, { userId: owner.id })).id,
        };
    };

    test('every lookup answers the oldest business, before and after a write to each of them', async () => {
        const { owner, oldest, second, third } = await threeBusinesses();
        const expected = {
            ownedBusiness: oldest.id,
            resolveBusinessContext: oldest.id,
            resolveBusinessActor: oldest.id,
            payroll: oldest.id,
            getBusinessProfile: oldest.id,
        };
        expect(await answers(owner)).toEqual(expected);
        for (const biz of [oldest, second, third, oldest]) {
            await prisma.businessProfile.update({ where: { id: biz.id }, data: { isPausedByOwner: true } });
            expect(await answers(owner)).toEqual(expected);
        }
    });

    test('a profile edit by the owner edits the oldest business, after writes to the others', async () => {
        const { owner, oldest, second, third } = await threeBusinesses();
        const businessService = require('../services/businessService');
        for (const biz of [second, third]) {
            await prisma.businessProfile.update({ where: { id: biz.id }, data: { isPausedByOwner: true } });
        }
        const edited = await businessService.updateBusinessProfile(prisma, { userId: owner.id, updates: { description: 'Open late' } });
        expect(edited.id).toBe(oldest.id);
        const descriptions = await prisma.businessProfile.findMany({ where: { userId: owner.id }, select: { id: true, description: true } });
        expect(descriptions.filter((d) => d.description === 'Open late').map((d) => d.id)).toEqual([oldest.id]);
    });

    test('saving settings through the portal keeps acting for the same business', async () => {
        const { owner, oldest, second, third } = await threeBusinesses();
        const app = express();
        app.set('prisma', prisma);
        app.use(express.json());
        app.use('/api/business-os', require('../routes/businessOSRoutes'));
        const auth = `Bearer ${jwt.sign({ id: owner.id, tokenVersion: 0 }, process.env.JWT_SECRET)}`;
        const send = (path, body) => request(app).patch(`/api/business-os${path}`).set('Authorization', auth).send(body);

        expect((await send('/overbooking', { allowed: true })).status).toBe(200);
        expect((await send('/pause', { paused: true })).status).toBe(200);
        expect((await send('/pause', { paused: false })).status).toBe(200);
        expect((await send('/overbooking', { allowed: true })).status).toBe(200);
        expect((await send('/pause', { paused: true })).status).toBe(200);

        const state = async (biz) => prisma.businessProfile.findUnique({ where: { id: biz.id }, select: { allowOverbooking: true, isPausedByOwner: true } });
        expect(await state(oldest)).toEqual({ allowOverbooking: true, isPausedByOwner: true });
        // The other two were never touched.
        expect(await state(second)).toEqual({ allowOverbooking: false, isPausedByOwner: false });
        expect(await state(third)).toEqual({ allowOverbooking: false, isPausedByOwner: false });
    });
});
