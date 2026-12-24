'use strict';
/**
 * Runs the Azaman team migration, exactly as written, on an in-memory PostgreSQL
 * engine and prints what it made. A child process of
 * __tests__/team-badges.test.js; it never connects to a database.
 */
const fs = require('node:fs');
const path = require('node:path');

const MIGRATION = path.join(__dirname, '../prisma/migrations/20261224200000_azaman_team_roles/migration.sql');

(async () => {
    const { PGlite } = await import('@electric-sql/pglite');
    const db = new PGlite();
    const rows = async (sql) => (await db.query(sql)).rows;
    await db.exec('CREATE TABLE "User" ("id" INTEGER PRIMARY KEY); INSERT INTO "User" VALUES (1), (2), (3);');
    await db.exec(fs.readFileSync(MIGRATION, 'utf8'));

    const columns = await rows(`SELECT column_name AS name, is_nullable AS nullable FROM information_schema.columns
        WHERE table_name = 'AzamanTeamRole' ORDER BY ordinal_position`);
    const give = (to, by, role = 'DEV') => db.query('INSERT INTO "AzamanTeamRole" ("userId", "role", "givenById") VALUES ($1, $2, $3)', [to, role, by])
        .then(() => 'accepted', (error) => error.code);
    const given = { first: await give(2, 1), again: await give(2, 1), nobody: await give(9, 1), unknownRole: await give(3, 1, 'OWNER'), other: await give(3, 2) };
    // A role added later sits beside the first one.
    await db.exec(`ALTER TYPE "AzamanTeamRoleName" ADD VALUE 'LATER'`);
    given.secondRole = await give(3, 1, 'LATER');

    await db.exec('DELETE FROM "User" WHERE "id" = 2');
    const afterPersonDeleted = await rows('SELECT "userId", "role", "givenById" FROM "AzamanTeamRole" ORDER BY "role"');
    console.log(`RESULT ${JSON.stringify({ usersKept: (await rows('SELECT * FROM "User"')).length, columns, given, afterPersonDeleted })}`);
    await db.close();

    // A database that already ran the migration this one replaces.
    const older = new PGlite();
    await older.exec(`CREATE TABLE "User" ("id" INTEGER PRIMARY KEY); INSERT INTO "User" VALUES (1), (2), (3);
        CREATE TABLE "DevBadge" ("userId" INTEGER PRIMARY KEY, "givenById" INTEGER, "givenAt" TIMESTAMP(3) NOT NULL);
        INSERT INTO "DevBadge" VALUES (2, 1, '2026-12-24 07:00:00'), (3, NULL, '2026-12-24 08:00:00');`);
    await older.exec(fs.readFileSync(MIGRATION, 'utf8'));
    const carried = (await older.query(`SELECT "userId", "role", "givenById", to_char("givenAt", 'HH24:MI') AS "at"
        FROM "AzamanTeamRole" ORDER BY "userId"`)).rows;
    console.log(`CARRIED ${JSON.stringify(carried)}`);
    await older.close();
})().catch((error) => { console.error(error); process.exit(1); });
