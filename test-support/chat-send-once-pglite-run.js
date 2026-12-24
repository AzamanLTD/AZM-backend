'use strict';
/**
 * Runs the send-once migration, exactly as written, on an in-memory PostgreSQL
 * engine whose tables already hold a repeated localId, and prints what the
 * unique rule accepts. A child process of __tests__/chat-send-once.test.js; it
 * never connects to a database.
 */
const fs = require('node:fs');
const path = require('node:path');

const MIGRATION = path.join(__dirname, '../prisma/migrations/20261224120000_chat_send_once/migration.sql');
const CHAT = { DirectMessage: 'friendshipId', GroupMessage: 'groupId', Message: 'conversationId', TicketMessage: 'ticketId' };

(async () => {
    const { PGlite } = await import('@electric-sql/pglite');
    const db = new PGlite();
    for (const [table, chat] of Object.entries(CHAT)) {
        await db.exec(`CREATE TABLE "${table}" ("id" TEXT PRIMARY KEY, "${chat}" TEXT NOT NULL, "senderId" INTEGER, "localId" TEXT);
            INSERT INTO "${table}" VALUES ('old1', 'c', 1, 'same'), ('old2', 'c', 1, 'same');`);
    }
    await db.exec(fs.readFileSync(MIGRATION, 'utf8'));

    const result = {};
    for (const [table, chat] of Object.entries(CHAT)) {
        const rows = async (sql) => (await db.query(sql)).rows;
        const insert = (id, chatId, senderId, key) => db.query(
            `INSERT INTO "${table}" ("id", "${chat}", "senderId", "sendOnceId") VALUES ($1, $2, $3, $4)`, [id, chatId, senderId, key],
        ).then(() => 'accepted', (error) => error.code);
        result[table] = {
            oldRowsKept: (await rows(`SELECT 1 FROM "${table}" WHERE "sendOnceId" IS NULL AND "localId" = 'same'`)).length,
            nullable: (await rows(`SELECT is_nullable AS n FROM information_schema.columns WHERE table_name = '${table}' AND column_name = 'sendOnceId'`))[0].n,
            first: await insert('a', 'c', 1, 'k'), again: await insert('b', 'c', 1, 'k'),
            otherSender: await insert('d', 'c', 2, 'k'), otherChat: await insert('e', 'c2', 1, 'k'),
            noId: await insert('f', 'c', 1, null), noIdAgain: await insert('g', 'c', 1, null),
        };
    }
    console.log(`RESULT ${JSON.stringify(result)}`);
    await db.close();
})().catch((error) => { console.error(error); process.exit(1); });
