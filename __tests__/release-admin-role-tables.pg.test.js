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
        try {
            // Give the connection its own search_path back before the schemas go.
            await db?.$executeRawUnsafe('RESET search_path');
        } finally {
            try { await db?.$disconnect(); } finally {
                try {
                    await admin?.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
                    await admin?.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${SCHEMA}_rollback" CASCADE`);
                } finally { await admin?.$disconnect(); }
            }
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

        it('are completed when only one is missing, and nothing that exists is touched', async () => {
            await db.$executeRawUnsafe('DROP TABLE "StaffActivityEvent"');
            expect(await exists('StaffActivityEvent')).toBe(false);

            expect(await quiet(() => installControlPlane(db))).toBe(true);

            expect(await exists('StaffActivityEvent')).toBe(true);
            expect(await count('StaffProfile')).toBe(1);
            // The rows an admin changed above are still changed: only the missing
            // table's statements ran, so no seed was written again.
            const [perm] = await db.$queryRawUnsafe(`SELECT "isActive" FROM "ControlPermission" WHERE "key" = 'audit.export'`);
            expect(perm.isActive).toBe(false);
            expect(await count('ControlDuty')).toBe(5);
            expect(await count('ControlPermission')).toBe(14);
        });

        it('a seed table missing alone is seeded alone', async () => {
            await db.$executeRawUnsafe('DROP TABLE "StaffDutyAssignment"');
            await db.$executeRawUnsafe('DROP TABLE "ControlDuty" CASCADE');

            expect(await quiet(() => installControlPlane(db))).toBe(true);

            expect(await count('ControlDuty')).toBe(6);
            const [perm] = await db.$queryRawUnsafe(`SELECT "isActive" FROM "ControlPermission" WHERE "key" = 'audit.export'`);
            expect(perm.isActive).toBe(false);
        });
    });

    describe('when the tables cannot all be made', () => {
        const SECOND = `${SCHEMA}_rollback`;
        const countIn = async (name) => (await db.$queryRawUnsafe(
            `SELECT count(*)::int AS n FROM unnest(ARRAY[${CONTROL_PLANE_TABLES.map((t) => `'${t}'`).join(',')}]::text[]) AS t(name)
              WHERE to_regclass(format('%I.%I', current_schema(), t.name)) IS NOT NULL`,
        ))[0].n;

        beforeAll(async () => {
            await admin.$executeRawUnsafe(`CREATE SCHEMA "${SECOND}"`);
        });

        it('creates none of them, so a retry starts clean and seeds them (all or nothing)', async () => {
            await db.$executeRawUnsafe(`SET search_path TO "${SECOND}"`);
            // A "User" with no primary key: the first three tables can be made, then
            // StaffProfile cannot point at it. Without one transaction the first
            // three would stay, and the next run would see tables and skip the seeds.
            await db.$executeRawUnsafe('CREATE TABLE "User" ("id" INTEGER)');
            await db.$executeRawUnsafe('INSERT INTO "User" ("id") VALUES (1)');
            const errors = jest.spyOn(console, 'error').mockImplementation(() => {});
            const failed = await quiet(() => installControlPlane(db));
            const said = errors.mock.calls.map((c) => c.join(' ')).join('\n');
            errors.mockRestore();

            expect(failed).toBe(false);
            expect(said).toContain('rolled back, nothing created');
            expect(await countIn(SECOND)).toBe(0);

            // The cause is mended; the retry makes all seven and seeds them.
            await db.$executeRawUnsafe('ALTER TABLE "User" ADD PRIMARY KEY ("id")');
            expect(await quiet(() => installControlPlane(db))).toBe(true);
            expect(await countIn(SECOND)).toBe(7);
            expect(await count('ControlPermission')).toBe(14);
            expect(await count('ControlDuty')).toBe(6);
        });
    });
});
