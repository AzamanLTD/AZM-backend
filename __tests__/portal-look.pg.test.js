'use strict';

// =============================================================================
// A business's look, against the real database.
//
// The look lives in businessMeta.portalLook beside keys other features own
// (custom permission templates, category fields, escrow protection). Writing
// the look must keep every other key, including one written by another
// request at the same moment, and going back to the starting look must
// remove the look and nothing else.
// Falsification: a read-modify-write (read businessMeta, spread, write back)
// keeps the other keys in the quiet case but loses the concurrent write.
// =============================================================================

const { seedBusiness } = require('./helpers/factories');

const url = process.env.TEST_DATABASE_URL;
const run = url ? describe : describe.skip;

const LOOK = {
    preset: null, accent: '#c8245c', paper: 'warm', rail: 'ink', shape: 'round', backdrop: 'glow', weave: true,
};

run('portal look (PostgreSQL)', () => {
    let prisma;
    let svc;

    beforeAll(() => {
        process.env.DATABASE_URL = url;
        process.env.NODE_ENV = 'test';
        const { PrismaClient } = require('@prisma/client');
        prisma = new PrismaClient();
        svc = require('../services/businessOS/portalLook');
    });
    afterAll(async () => { await prisma?.$disconnect(); });
    afterEach(async () => {
        await prisma.$executeRawUnsafe('TRUNCATE TABLE "User" RESTART IDENTITY CASCADE');
    }, 15000);

    const metaOf = async (id) => (await prisma.businessProfile.findUnique({ where: { id }, select: { businessMeta: true } })).businessMeta;

    test('a first look is kept on a business with no settings', async () => {
        const { biz } = await seedBusiness(prisma);
        await svc.savePortalLook(prisma, biz.id, svc.parsePortalLook(LOOK));
        expect(await metaOf(biz.id)).toEqual({ portalLook: LOOK });
    });

    test('the other settings are kept, and a second look replaces the first', async () => {
        const { biz } = await seedBusiness(prisma);
        await prisma.businessProfile.update({
            where: { id: biz.id },
            data: { businessMeta: { customPermissionTemplates: [{ name: 'Waiter', permissions: ['restaurant.dinein.manage'] }], escrowProtection: { enabled: false } } },
        });
        await svc.savePortalLook(prisma, biz.id, svc.parsePortalLook(LOOK));
        await svc.savePortalLook(prisma, biz.id, svc.parsePortalLook({ ...LOOK, accent: '#1F5FD0', preset: 'atlantic' }));
        const meta = await metaOf(biz.id);
        expect(meta.customPermissionTemplates).toEqual([{ name: 'Waiter', permissions: ['restaurant.dinein.manage'] }]);
        expect(meta.escrowProtection).toEqual({ enabled: false });
        expect(meta.portalLook).toEqual({ ...LOOK, accent: '#1f5fd0', preset: 'atlantic' });
    });

    test('a write to another key that lands at the same moment is not lost', async () => {
        const { biz } = await seedBusiness(prisma);
        await prisma.businessProfile.update({ where: { id: biz.id }, data: { businessMeta: { a: 1 } } });
        // Another feature writes its key in a transaction that is still open
        // when the look is saved. The look's statement (on its own
        // connection) waits for the row lock, then merges into what that
        // transaction committed. The commit happens only once the database
        // shows the save waiting on the lock, so the race is real, not timed.
        let saving;
        await prisma.$transaction(async (tx) => {
            await tx.$executeRaw`UPDATE "BusinessProfile" SET "businessMeta" = "businessMeta" || '{"b": 2}'::jsonb WHERE "id" = ${biz.id}`;
            saving = svc.savePortalLook(prisma, biz.id, svc.parsePortalLook(LOOK));
            // Held, so an early failure is reported by the await below and not
            // as an unhandled rejection while the loop polls.
            saving.catch(() => {});
            for (let i = 0; i < 200; i += 1) {
                const rows = await prisma.$queryRaw`
                    SELECT count(*)::int AS n FROM pg_stat_activity
                     WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%portalLook%'`;
                if (rows[0].n > 0) return;
                await new Promise((r) => setTimeout(r, 25));
            }
            throw new Error('The look was never seen waiting for the row lock.');
        }, { timeout: 10000 });
        await saving;
        expect(await metaOf(biz.id)).toEqual({ a: 1, b: 2, portalLook: LOOK });
    }, 15000);

    test('going back to the starting look removes the look and nothing else', async () => {
        const { biz } = await seedBusiness(prisma);
        await prisma.businessProfile.update({ where: { id: biz.id }, data: { businessMeta: { keep: true } } });
        await svc.savePortalLook(prisma, biz.id, svc.parsePortalLook(LOOK));
        await svc.clearPortalLook(prisma, biz.id);
        expect(await metaOf(biz.id)).toEqual({ keep: true });
        // Again, with no look: still fine.
        await expect(svc.clearPortalLook(prisma, biz.id)).resolves.toBe(null);
    });

    test('a JSON null in the column is no settings: the look is kept', async () => {
        const { biz } = await seedBusiness(prisma);
        await prisma.$executeRaw`UPDATE "BusinessProfile" SET "businessMeta" = 'null'::jsonb WHERE "id" = ${biz.id}`;
        await svc.savePortalLook(prisma, biz.id, svc.parsePortalLook(LOOK));
        expect(await metaOf(biz.id)).toEqual({ portalLook: LOOK });
    });

    test('settings that are not an object are refused and left as they are', async () => {
        const { biz } = await seedBusiness(prisma);
        await prisma.$executeRaw`UPDATE "BusinessProfile" SET "businessMeta" = '["odd"]'::jsonb WHERE "id" = ${biz.id}`;
        await expect(svc.savePortalLook(prisma, biz.id, svc.parsePortalLook(LOOK))).rejects.toMatchObject({ status: 409 });
        expect(await metaOf(biz.id)).toEqual(['odd']);
    });
});
