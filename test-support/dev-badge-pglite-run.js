'use strict';
/**
 * Runs the Dev badge migration, exactly as written, on an in-memory PostgreSQL
 * engine and prints what it made. A child process of
 * __tests__/team-badges.test.js; it never connects to a database.
 */
const fs = require('node:fs');
const path = require('node:path');

const MIGRATION = path.join(__dirname, '../prisma/migrations/20261224180000_dev_badge/migration.sql');

(async () => {
    const { PGlite } = await import('@electric-sql/pglite');
    const db = new PGlite();
    const rows = async (sql) => (await db.query(sql)).rows;
    await db.exec('CREATE TABLE "User" ("id" INTEGER PRIMARY KEY); INSERT INTO "User" VALUES (1), (2), (3);');
    await db.exec(fs.readFileSync(MIGRATION, 'utf8'));

    const columns = await rows(`SELECT column_name AS name, is_nullable AS nullable FROM information_schema.columns
        WHERE table_name = 'DevBadge' ORDER BY ordinal_position`);
    const give = (to, by) => db.query('INSERT INTO "DevBadge" ("userId", "givenById") VALUES ($1, $2)', [to, by])
        .then(() => 'accepted', (error) => error.code);
    const badges = { first: await give(2, 1), again: await give(2, 1), nobody: await give(9, 1), other: await give(3, 2) };

    await db.exec('DELETE FROM "User" WHERE "id" = 2');
    const afterPersonDeleted = await rows('SELECT "userId", "givenById" FROM "DevBadge"');
    console.log(`RESULT ${JSON.stringify({ usersKept: (await rows('SELECT * FROM "User"')).length, columns, badges, afterPersonDeleted })}`);
    await db.close();
})().catch((error) => { console.error(error); process.exit(1); });
