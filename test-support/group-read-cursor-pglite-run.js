'use strict';
/**
 * Runs the group read cursor migration, exactly as written, on an in-memory
 * PostgreSQL engine and prints what it made. A child process of
 * __tests__/group-read-cursor.test.js; it never connects to a database.
 */
const fs = require('node:fs');
const path = require('node:path');

const MIGRATION = path.join(__dirname, '../prisma/migrations/20261222090000_group_read_cursor/migration.sql');

(async () => {
    const { PGlite } = await import('@electric-sql/pglite');
    const db = new PGlite();
    await db.exec(`CREATE TABLE "User" ("id" INTEGER PRIMARY KEY);
        CREATE TABLE "GroupChat" ("id" TEXT PRIMARY KEY);
        INSERT INTO "User" VALUES (1), (2);
        INSERT INTO "GroupChat" VALUES ('g'), ('h');`);
    await db.exec(fs.readFileSync(MIGRATION, 'utf8'));

    const columns = (await db.query(`SELECT column_name AS name, is_nullable AS nullable FROM information_schema.columns
        WHERE table_name = 'GroupReadCursor' ORDER BY ordinal_position`)).rows;
    const insert = (groupId, userId) => db.query(
        'INSERT INTO "GroupReadCursor" VALUES ($1, $2, \'m\', now(), now())', [groupId, userId],
    ).then(() => 'accepted', (error) => error.code);
    const inserts = {
        first: await insert('g', 1), otherMember: await insert('g', 2), otherGroup: await insert('h', 1),
        repeated: await insert('g', 1), missingGroup: await insert('nope', 1), missingUser: await insert('g', 9),
    };
    const left = async () => (await db.query('SELECT "groupId", "userId" FROM "GroupReadCursor" ORDER BY 1, 2')).rows
        .map((r) => `${r.groupId}:${r.userId}`);
    await db.exec('DELETE FROM "User" WHERE "id" = 2');
    const afterUserDeleted = await left();
    await db.exec('DELETE FROM "GroupChat" WHERE "id" = \'h\'');
    const afterGroupDeleted = await left();
    console.log(`RESULT ${JSON.stringify({ columns, inserts, afterUserDeleted, afterGroupDeleted })}`);
    await db.close();
})().catch((error) => { console.error(error); process.exit(1); });
