'use strict';
/**
 * Runs the message star migration, exactly as written, on an in-memory
 * PostgreSQL engine and prints what it made. A child process of
 * __tests__/message-stars.test.js; it never connects to a database.
 */
const fs = require('node:fs');
const path = require('node:path');

const MIGRATION = path.join(__dirname, '../prisma/migrations/20261222100000_message_stars/migration.sql');

(async () => {
    const { PGlite } = await import('@electric-sql/pglite');
    const db = new PGlite();
    await db.exec(`CREATE TABLE "User" ("id" INTEGER PRIMARY KEY);
        INSERT INTO "User" VALUES (1), (2);`);
    for (const table of ['DirectMessage', 'GroupMessage', 'Message']) {
        // Every message carries the old shared flag.
        await db.exec(`CREATE TABLE "${table}" ("id" TEXT PRIMARY KEY, "isStarred" BOOLEAN NOT NULL);
            INSERT INTO "${table}" VALUES ('m', true), ('n', true);`);
    }
    await db.exec(fs.readFileSync(MIGRATION, 'utf8'));

    const rows = async (sql) => (await db.query(sql)).rows;
    const starsAtStart = (await rows('SELECT * FROM "MessageStar"')).length;
    const columns = await rows(`SELECT column_name AS name, is_nullable AS nullable FROM information_schema.columns
        WHERE table_name = 'MessageStar' ORDER BY ordinal_position`);
    const indexes = (await rows(`SELECT indexname AS name FROM pg_indexes WHERE tablename = 'MessageStar' ORDER BY 1`)).map((r) => r.name);

    let seq = 0;
    const star = (userId, direct, group, trade) => db.query(
        'INSERT INTO "MessageStar" ("id", "userId", "directMessageId", "groupMessageId", "tradeMessageId") VALUES ($1, $2, $3, $4, $5)',
        [`s${seq += 1}`, userId, direct, group, trade],
    ).then(() => 'accepted', (error) => error.code);
    const inserts = {
        direct: await star(1, 'm', null, null), group: await star(1, null, 'm', null), trade: await star(1, null, null, 'm'),
        otherPerson: await star(2, 'm', null, null), otherMessage: await star(1, 'n', null, null),
        directAgain: await star(1, 'm', null, null), groupAgain: await star(1, null, 'm', null), tradeAgain: await star(1, null, null, 'm'),
        noMessage: await star(1, null, null, null), twoMessages: await star(1, 'n', 'n', null),
        missingMessage: await star(1, 'gone', null, null), missingUser: await star(9, 'n', null, null),
    };
    const left = async () => (await rows('SELECT "userId" AS u, "directMessageId" AS d, "groupMessageId" AS g, "tradeMessageId" AS t FROM "MessageStar" ORDER BY "id"'))
        .map((r) => [r.u, r.d && `direct:${r.d}`, r.g && `group:${r.g}`, r.t && `trade:${r.t}`].filter(Boolean).join(' '));
    await db.exec('DELETE FROM "User" WHERE "id" = 2');
    const afterUserDeleted = await left();
    const afterMessageDeleted = {};
    for (const table of ['DirectMessage', 'GroupMessage', 'Message']) {
        await db.exec(`DELETE FROM "${table}" WHERE "id" = 'm'`);
        afterMessageDeleted[table] = await left();
    }
    const oldFlagKept = (await rows('SELECT "isStarred" FROM "DirectMessage"')).every((r) => r.isStarred === true);
    console.log(`RESULT ${JSON.stringify({ starsAtStart, columns, indexes, inserts, afterUserDeleted, afterMessageDeleted, oldFlagKept })}`);
    await db.close();
})().catch((error) => { console.error(error); process.exit(1); });
