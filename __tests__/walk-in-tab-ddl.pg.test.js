/**
 * The walk-in tab DDL on real PostgreSQL, applied to the shape production has
 * today.
 *
 * CI builds its database with `prisma db push` from the new schema, so by the
 * time the installers run every column already exists and the "add what is
 * missing" half of infra/lib/walkInTabDdl.js never executes there. This suite
 * builds the four tables as they are before this change (DineInTab.customerId
 * NOT NULL, no guestLabel, no ticket-to-tab columns) in a scratch schema and
 * runs exactly the installer's statements against them:
 *
 *   • on the old shape they add guestLabel, the label CHECK, the nullable
 *     customer, and both ticket links with their foreign keys and indexes;
 *   • existing tabs, which all have a customer, are untouched and valid;
 *   • the database refuses a walk-in tab without a label;
 *   • run again they change nothing and take no lock on any of the tables.
 *     The installer runs at every boot, and an ALTER TABLE ... IF NOT EXISTS
 *     would still take an ACCESS EXCLUSIVE lock on a live table.
 */
const { PrismaClient } = require('@prisma/client');
const { WALK_IN_TAB_DDL } = require('../infra/lib/walkInTabDdl');

const url = process.env.TEST_DATABASE_URL;
if (!url) console.warn('[walk-in-tab-ddl] TEST_DATABASE_URL not set — skipping.');
const run = url ? describe : describe.skip;

const SCHEMA = 'walkin_tab_ddl_rehearsal';
const TABLES = ['DineInTab', 'DineInTabItem', 'KitchenOrder', 'KitchenOrderItem'];

run('walk-in tab DDL on the pre-change shape (real PostgreSQL)', () => {
    let db;

    // Every statement in one transaction on one connection, inside the
    // scratch schema, so current_schema() in the DDL resolves to it.
    const inScratch = (fn) => db.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`SET LOCAL search_path TO ${SCHEMA}`);
        return fn(tx);
    });

    const applyDdl = (tx) => WALK_IN_TAB_DDL.reduce(
        (prev, statement) => prev.then(() => tx.$executeRawUnsafe(statement)),
        Promise.resolve(),
    );

    // Locks this transaction holds on the four tables (the catalogue reads
    // lock only pg_catalog relations, which are not counted).
    const tableLocks = (tx) => tx.$queryRawUnsafe(
        `SELECT c.relname AS relation, l.mode AS mode
           FROM pg_locks l
           JOIN pg_class c ON c.oid = l.relation
           JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE l.pid = pg_backend_pid() AND n.nspname = $1 AND c.relname = ANY($2::text[])`,
        SCHEMA, TABLES,
    );

    const column = (table, name) => db.$queryRawUnsafe(
        `SELECT is_nullable, data_type, character_maximum_length
           FROM information_schema.columns
          WHERE table_schema = $1 AND table_name = $2 AND column_name = $3`,
        SCHEMA, table, name,
    ).then((rows) => rows[0] || null);

    const constraint = (name) => db.$queryRawUnsafe(
        `SELECT c.contype, pg_get_constraintdef(c.oid) AS def
           FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace
          WHERE n.nspname = $1 AND c.conname = $2`,
        SCHEMA, name,
    ).then((rows) => rows[0] || null);

    const index = (name) => db.$queryRawUnsafe(
        'SELECT indexdef FROM pg_indexes WHERE schemaname = $1 AND indexname = $2',
        SCHEMA, name,
    ).then((rows) => rows[0] || null);

    beforeAll(async () => {
        db = new PrismaClient({ datasources: { db: { url } } });
        await db.$executeRawUnsafe(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
        await db.$executeRawUnsafe(`CREATE SCHEMA ${SCHEMA}`);
        // The four tables as production has them before this change (only the
        // columns the DDL touches or needs).
        await inScratch(async (tx) => {
            await tx.$executeRawUnsafe('CREATE TABLE "User" ("id" SERIAL PRIMARY KEY)');
            await tx.$executeRawUnsafe(`CREATE TABLE "DineInTab" (
                "id" TEXT PRIMARY KEY,
                "customerId" INTEGER NOT NULL REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
                "status" TEXT NOT NULL DEFAULT 'OPEN')`);
            await tx.$executeRawUnsafe(`CREATE TABLE "DineInTabItem" (
                "id" TEXT PRIMARY KEY,
                "dineInTabId" TEXT NOT NULL REFERENCES "DineInTab"("id") ON DELETE CASCADE)`);
            await tx.$executeRawUnsafe('CREATE TABLE "KitchenOrder" ("id" TEXT PRIMARY KEY)');
            await tx.$executeRawUnsafe(`CREATE TABLE "KitchenOrderItem" (
                "id" TEXT PRIMARY KEY,
                "kitchenOrderId" TEXT NOT NULL REFERENCES "KitchenOrder"("id") ON DELETE CASCADE)`);
            await tx.$executeRawUnsafe('INSERT INTO "User" ("id") VALUES (1)');
            await tx.$executeRawUnsafe(`INSERT INTO "DineInTab" ("id", "customerId", "status") VALUES ('legacy-tab', 1, 'PAID')`);
        });
    });

    afterAll(async () => {
        await db.$executeRawUnsafe(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
        await db.$disconnect();
    });

    test('on the old shape it adds the walk-in and ticket columns, and it does take locks to do so', async () => {
        expect((await column('DineInTab', 'customerId')).is_nullable).toBe('NO');
        expect(await column('DineInTab', 'guestLabel')).toBeNull();

        const locks = await inScratch(async (tx) => {
            await applyDdl(tx);
            return tableLocks(tx);
        });
        // The first run really alters the tables (the lock probe below would
        // be meaningless if it could not see these).
        expect(locks.some((l) => l.relation === 'DineInTab' && l.mode === 'AccessExclusiveLock')).toBe(true);

        expect(await column('DineInTab', 'customerId')).toMatchObject({ is_nullable: 'YES' });
        expect(await column('DineInTab', 'guestLabel')).toMatchObject({ is_nullable: 'YES', character_maximum_length: 100 });
        expect(await column('KitchenOrder', 'dineInTabId')).toMatchObject({ is_nullable: 'YES', data_type: 'text' });
        expect(await column('KitchenOrderItem', 'dineInTabItemId')).toMatchObject({ is_nullable: 'YES', data_type: 'text' });

        expect((await constraint('ck_dineintab_walk_in_has_label')).contype).toBe('c');
        expect((await constraint('KitchenOrder_dineInTabId_fkey')).def)
            .toMatch(/FOREIGN KEY \("dineInTabId"\) REFERENCES (\w+\.)?"DineInTab"\(id\) ON UPDATE CASCADE ON DELETE SET NULL/);
        expect((await constraint('KitchenOrderItem_dineInTabItemId_fkey')).def)
            .toMatch(/FOREIGN KEY \("dineInTabItemId"\) REFERENCES (\w+\.)?"DineInTabItem"\(id\) ON UPDATE CASCADE ON DELETE SET NULL/);
        expect(await index('KitchenOrder_dineInTabId_idx')).not.toBeNull();
        expect(await index('KitchenOrderItem_dineInTabItemId_idx')).not.toBeNull();
    });

    test('the tab that was already there is unchanged and still valid', async () => {
        const rows = await inScratch((tx) => tx.$queryRawUnsafe('SELECT "customerId", "guestLabel", "status" FROM "DineInTab" WHERE "id" = $1', 'legacy-tab'));
        expect(rows).toEqual([{ customerId: 1, guestLabel: null, status: 'PAID' }]);
    });

    test('the database refuses a walk-in tab without a label, and takes one with a label', async () => {
        for (const label of [null, '', '   ', '\t', ' \n ']) {
            await expect(inScratch((tx) => tx.$executeRawUnsafe(
                'INSERT INTO "DineInTab" ("id", "customerId", "guestLabel") VALUES ($1, NULL, $2)', `walk-in-${label}`, label,
            ))).rejects.toThrow(/ck_dineintab_walk_in_has_label/);
        }
        await inScratch((tx) => tx.$executeRawUnsafe(
            'INSERT INTO "DineInTab" ("id", "customerId", "guestLabel") VALUES ($1, NULL, $2)', 'walk-in-ama', 'Ama',
        ));
        const rows = await inScratch((tx) => tx.$queryRawUnsafe('SELECT "customerId", "guestLabel" FROM "DineInTab" WHERE "id" = $1', 'walk-in-ama'));
        expect(rows).toEqual([{ customerId: null, guestLabel: 'Ama' }]);
    });

    test('run again on the converged shape, it changes nothing and locks none of the tables', async () => {
        const before = await inScratch((tx) => tx.$queryRawUnsafe(
            `SELECT table_name, column_name, is_nullable FROM information_schema.columns
              WHERE table_schema = $1 ORDER BY table_name, column_name`, SCHEMA));
        const locks = await inScratch(async (tx) => {
            await applyDdl(tx);
            await applyDdl(tx);
            return tableLocks(tx);
        });
        expect(locks).toEqual([]);
        const after = await inScratch((tx) => tx.$queryRawUnsafe(
            `SELECT table_name, column_name, is_nullable FROM information_schema.columns
              WHERE table_schema = $1 ORDER BY table_name, column_name`, SCHEMA));
        expect(after).toEqual(before);
    });

    test('a ticket line loses its link, not its record, when its tab line goes', async () => {
        await inScratch(async (tx) => {
            await tx.$executeRawUnsafe(`INSERT INTO "DineInTabItem" ("id", "dineInTabId") VALUES ('line-1', 'walk-in-ama')`);
            await tx.$executeRawUnsafe(`INSERT INTO "KitchenOrder" ("id", "dineInTabId") VALUES ('ticket-1', 'walk-in-ama')`);
            await tx.$executeRawUnsafe(`INSERT INTO "KitchenOrderItem" ("id", "kitchenOrderId", "dineInTabItemId") VALUES ('ticket-line-1', 'ticket-1', 'line-1')`);
            await tx.$executeRawUnsafe(`DELETE FROM "DineInTabItem" WHERE "id" = 'line-1'`);
        });
        const rows = await inScratch((tx) => tx.$queryRawUnsafe(`SELECT "dineInTabItemId" FROM "KitchenOrderItem" WHERE "id" = 'ticket-line-1'`));
        expect(rows).toEqual([{ dineInTabItemId: null }]);
    });
});
