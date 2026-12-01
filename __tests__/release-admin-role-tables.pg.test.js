/**
 * The admin role tables, on a real PostgreSQL, from the shape production has.
 *
 * WHY THIS SUITE EXISTS: on 1 Dec 2026, after a release, every admin request
 * answered 503 in production. The admin role check reads "AdminRoleAssignment",
 * and production had never had it: CI's `prisma db push` made it, so CI never
 * noticed, and no installer in the release chain created it. The control-plane
 * tables (Team and Control plane pages) were missing the same way: CI applies
 * their migration by hand, production never did.
 *
 * `install-prod-drift-remediation.js` now creates them. This runs just those two
 * parts, as the release does, against a schema that has none of them.
 *
 * It uses a throwaway SCHEMA, not `db push` (which would create the very tables
 * under test) and not a new database: the installer asks the catalogue about
 * `current_schema()` everywhere, so a schema is enough, and it runs on any
 * PostgreSQL. Skipped without TEST_DATABASE_URL.
 */
const { PrismaClient } = require('@prisma/client');
const {
    installAdminRoleAssignment, installControlPlane, CONTROL_PLANE_TABLES,
} = require('../infra/install-prod-drift-remediation');

const BASE = process.env.TEST_DATABASE_URL;
const hasDb = !!BASE;
if (!hasDb) console.warn('[admin-role-tables] TEST_DATABASE_URL not set — skipping.');

const SCHEMA = `azm_admin_tables_${process.pid}_${Date.now()}`;
const run = hasDb ? describe : describe.skip;

// One connection, so the search_path set on it below is the one every query uses.
function singleConnectionUrl() {
    const u = new URL(BASE);
    u.searchParams.set('connection_limit', '1');
    return u.toString();
}

run('the admin role tables, created from the shape production has', () => {
    let admin;
    let db;

    // Set explicitly (not through the URL's schema=): that setting is ignored by some
    // servers, and the installer reads current_schema() everywhere.
    const inSchema = () => db.$executeRawUnsafe(`SET search_path TO "${SCHEMA}"`);
    beforeEach(async () => { await inSchema(); });

    const exists = async (name) => (await db.$queryRawUnsafe(
        `SELECT to_regclass(format('%I.%I', current_schema(), '${name}')) IS NOT NULL AS found`,
    ))[0].found;
    const count = async (table) => Number((await db.$queryRawUnsafe(`SELECT count(*)::int AS n FROM "${table}"`))[0].n);
    const quiet = async (fn) => {
        const log = jest.spyOn(console, 'log').mockImplementation(() => {});
        try { return await fn(); } finally { log.mockRestore(); }
    };

    beforeAll(async () => {
        admin = new PrismaClient({ datasourceUrl: BASE });
        await admin.$executeRawUnsafe(`CREATE SCHEMA "${SCHEMA}"`);
        db = new PrismaClient({ datasourceUrl: singleConnectionUrl() });
        await inSchema();
        // The one table everything points at, as small as it can be.
        await db.$executeRawUnsafe('CREATE TABLE "User" ("id" SERIAL PRIMARY KEY)');
        await db.$executeRawUnsafe('INSERT INTO "User" ("id") VALUES (1), (2)');
    });

    afterAll(async () => {
        try { await db?.$disconnect(); } finally {
            try { await admin?.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`); } finally { await admin?.$disconnect(); }
        }
    });

    describe('AdminRoleAssignment', () => {
        it('is absent to begin with, as in production', async () => {
            expect(await exists('AdminRoleAssignment')).toBe(false);
        });

        it('is created, with its unique index, and repeating it changes nothing', async () => {
            expect(await quiet(() => installAdminRoleAssignment(db))).toBe(true);
            expect(await exists('AdminRoleAssignment')).toBe(true);
            expect(await exists('AdminRoleAssignment_userId_key')).toBe(true);
            await db.$executeRawUnsafe(`INSERT INTO "AdminRoleAssignment" ("userId", "role", "updatedAt") VALUES (1, 'FINANCE_ADMIN', now())`);

            expect(await quiet(() => installAdminRoleAssignment(db))).toBe(true);
            expect(await count('AdminRoleAssignment')).toBe(1);
        });

        it('holds one role per account, and fills assignedAt itself', async () => {
            await expect(db.$executeRawUnsafe(
                `INSERT INTO "AdminRoleAssignment" ("userId", "role", "updatedAt") VALUES (1, 'READ_ONLY_ADMIN', now())`,
            )).rejects.toThrow(/23505/) // unique_violation;
            const [row] = await db.$queryRawUnsafe('SELECT "assignedAt", "assignedBy" FROM "AdminRoleAssignment" WHERE "userId" = 1');
            expect(row.assignedAt).toBeInstanceOf(Date);
            expect(row.assignedBy).toBeNull();
        });

        it('has the columns prisma/schema.prisma declares', async () => {
            const cols = await db.$queryRawUnsafe(
                `SELECT column_name, data_type, is_nullable, character_maximum_length FROM information_schema.columns
                  WHERE table_schema = current_schema() AND table_name = 'AdminRoleAssignment' ORDER BY ordinal_position`,
            );
            expect(cols.map((c) => [c.column_name, c.data_type, c.is_nullable])).toEqual([
                ['id', 'integer', 'NO'], ['userId', 'integer', 'NO'], ['role', 'character varying', 'NO'],
                ['assignedBy', 'integer', 'YES'], ['assignedAt', 'timestamp without time zone', 'NO'],
                ['updatedAt', 'timestamp without time zone', 'NO'],
            ]);
            expect(cols.find((c) => c.column_name === 'role').character_maximum_length).toBe(30);
        });
    });

    describe('the control-plane tables', () => {
        it('are all absent to begin with, as in production', async () => {
            for (const t of CONTROL_PLANE_TABLES) expect([t, await exists(t)]).toEqual([t, false]);
        });

        it('are created from their migration, with the starting permissions and duties', async () => {
            expect(await quiet(() => installControlPlane(db))).toBe(true);
            for (const t of CONTROL_PLANE_TABLES) expect([t, await exists(t)]).toEqual([t, true]);
            expect(await count('ControlPermission')).toBe(14);
            expect(await count('ControlDuty')).toBe(6);
            expect(await count('StaffProfile')).toBe(0);
        });

        it('keep the rules the migration set: a profile needs a real user and a valid class', async () => {
            await expect(db.$executeRawUnsafe(
                `INSERT INTO "StaffProfile" ("userId", "authorityClass") VALUES (999, 'ADMIN')`,
            )).rejects.toThrow(/23503/) // foreign_key_violation;
            await expect(db.$executeRawUnsafe(
                `INSERT INTO "StaffProfile" ("userId", "authorityClass") VALUES (1, 'WIZARD')`,
            )).rejects.toThrow(/23514/) // check_violation;
            await db.$executeRawUnsafe(`INSERT INTO "StaffProfile" ("userId", "authorityClass") VALUES (1, 'ADMIN')`);
            expect(await count('StaffProfile')).toBe(1);
        });

        it('are not seeded again once they exist: what an admin changed stays changed', async () => {
            await db.$executeRawUnsafe(`UPDATE "ControlPermission" SET "isActive" = false WHERE "key" = 'audit.export'`);
            await db.$executeRawUnsafe(`DELETE FROM "ControlDuty" WHERE "key" = 'TECHNICAL_OPERATIONS'`);

            expect(await quiet(() => installControlPlane(db))).toBe(true);

            const [perm] = await db.$queryRawUnsafe(`SELECT "isActive" FROM "ControlPermission" WHERE "key" = 'audit.export'`);
            expect(perm.isActive).toBe(false);
            expect(await count('ControlDuty')).toBe(5);
            expect(await count('StaffProfile')).toBe(1);
        });

        it('are completed when only one is missing, and nothing that exists is lost', async () => {
            await db.$executeRawUnsafe('DROP TABLE "StaffActivityEvent"');
            expect(await exists('StaffActivityEvent')).toBe(false);

            expect(await quiet(() => installControlPlane(db))).toBe(true);

            expect(await exists('StaffActivityEvent')).toBe(true);
            expect(await count('StaffProfile')).toBe(1);
            expect(await count('ControlPermission')).toBe(14);
        });
    });
});
