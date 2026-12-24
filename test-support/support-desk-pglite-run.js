'use strict';
/**
 * Runs the support desk migration, exactly as written, on an in-memory
 * PostgreSQL engine and prints what it made. A child process of
 * __tests__/support-desk.test.js; it never connects to a database.
 */
const fs = require('node:fs');
const path = require('node:path');

const MIGRATION = path.join(__dirname, '../prisma/migrations/20261224210000_support_desk/migration.sql');

(async () => {
    const { PGlite } = await import('@electric-sql/pglite');
    const db = new PGlite();
    const rows = async (sql) => (await db.query(sql)).rows;
    const attempt = (sql) => db.query(sql).then(() => 'accepted', (error) => error.code);
    await db.exec('CREATE TABLE "User" ("id" INTEGER PRIMARY KEY); INSERT INTO "User" VALUES (1), (2), (3);');
    await db.exec(fs.readFileSync(MIGRATION, 'utf8'));

    const open = (id, user, once) => attempt(`INSERT INTO "SupportConversation" ("id", "userId", "kind", "topic", "sendOnceId", "updatedAt")
        VALUES ('${id}', ${user}, 'PROBLEM', 'PAYMENTS', '${once}', now())`);
    const say = (id, conversation, from, author, once) => attempt(`INSERT INTO "SupportMessage" ("id", "conversationId", "from", "authorId", "text", "sendOnceId")
        VALUES ('${id}', '${conversation}', '${from}', ${author}, 'x', '${once}')`);
    const shift = (id, start, end) => attempt(`INSERT INTO "SupportShift" ("id", "userId", "day", "startMinute", "endMinute") VALUES ('${id}', 2, 1, ${start}, ${end})`);

    const opened = { first: await open('c1', 1, 'a'), again: await open('c2', 1, 'a'), other: await open('c3', 3, 'a') };
    const said = { first: await say('m1', 'c1', 'PERSON', 1, 'a'), again: await say('m2', 'c1', 'PERSON', 1, 'a'), staff: await say('m3', 'c1', 'SUPPORT', 2, 'a') };
    await db.exec('INSERT INTO "SupportAgent" ("userId", "givenById") VALUES (2, 1)');
    const shifts = { first: await shift('s1', 540, 1020), again: await shift('s2', 540, 1020), empty: await shift('s3', 540, 540), late: await shift('s4', 540, 1500) };

    await db.exec('UPDATE "SupportConversation" SET "assignedToId" = 2 WHERE "id" = \'c1\'; DELETE FROM "User" WHERE "id" = 2');
    const afterStaffDeleted = {
        conversations: await rows('SELECT "id", "assignedToId" FROM "SupportConversation" ORDER BY "id"'),
        messages: await rows('SELECT "id", "authorId" FROM "SupportMessage" ORDER BY "id"'),
        shifts: (await rows('SELECT 1 FROM "SupportShift"')).length,
    };
    await db.exec('DELETE FROM "User" WHERE "id" = 1');
    const afterPersonDeleted = {
        conversations: await rows('SELECT "id" FROM "SupportConversation"'), messages: (await rows('SELECT 1 FROM "SupportMessage"')).length,
    };
    console.log(`RESULT ${JSON.stringify({ opened, said, shifts, afterStaffDeleted, afterPersonDeleted })}`);
    await db.close();
})().catch((error) => { console.error(error); process.exit(1); });
