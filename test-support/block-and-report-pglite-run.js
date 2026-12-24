'use strict';
/**
 * Runs the block and report migration, exactly as written, on an in-memory
 * PostgreSQL engine and prints what it made. A child process of
 * __tests__/content-reports.test.js; it never connects to a database.
 */
const fs = require('node:fs');
const path = require('node:path');

const MIGRATION = path.join(__dirname, '../prisma/migrations/20261224100000_block_and_report/migration.sql');

(async () => {
    const { PGlite } = await import('@electric-sql/pglite');
    const db = new PGlite();
    const rows = async (sql) => (await db.query(sql)).rows;
    await db.exec('CREATE TABLE "User" ("id" INTEGER PRIMARY KEY); INSERT INTO "User" VALUES (1), (2), (3);');
    await db.exec(fs.readFileSync(MIGRATION, 'utf8'));
    const usersKept = (await rows('SELECT * FROM "User"')).length === 3;

    const columns = {};
    for (const table of ['UserBlock', 'ContentReport']) {
        columns[table] = await rows(`SELECT column_name AS name, is_nullable AS nullable FROM information_schema.columns
            WHERE table_name = '${table}' ORDER BY ordinal_position`);
    }

    const answer = (sql, values) => db.query(sql, values).then(() => 'accepted', (error) => error.code);
    let seq = 0;
    const block = (a, b) => answer('INSERT INTO "UserBlock" ("id", "blockerId", "blockedId") VALUES ($1, $2, $3)', [`b${seq += 1}`, a, b]);
    const blocks = { first: await block(1, 2), back: await block(2, 1), again: await block(1, 2), self: await block(1, 1), nobody: await block(1, 9) };

    const report = ({ reporter = 1, target = 2, type = 'USER', status = 'OPEN', key = null, details = null }) => answer(
        `INSERT INTO "ContentReport" ("id", "reporterId", "targetUserId", "targetType", "targetId", "reason", "status", "openKey", "details", "updatedAt")
         VALUES ($1, $2, $3, $4, '2', 'SPAM', $5, $6, $7, now())`,
        [`r${seq += 1}`, reporter, target, type, status, key, details],
    );
    const reports = {
        first: await report({ key: '1:USER:2' }), sameKey: await report({ key: '1:USER:2' }),
        noKey: await report({ target: 1, status: 'DISMISSED' }), noKeyAgain: await report({ reporter: 2, target: 1, status: 'ACTIONED' }),
        closedWithKey: await report({ key: 'x', status: 'ACTIONED' }), badType: await report({ type: 'TRADE' }),
        longDetails: await report({ details: 'x'.repeat(501) }),
    };

    await db.exec('DELETE FROM "User" WHERE "id" = 1');
    const blocksAfterPersonDeleted = (await rows('SELECT * FROM "UserBlock"')).length;
    const reportsAfterPersonDeleted = await rows('SELECT "reporterId", "targetUserId" FROM "ContentReport" ORDER BY length("id"), "id"');
    console.log(`RESULT ${JSON.stringify({ usersKept, columns, blocks, reports, blocksAfterPersonDeleted, reportsAfterPersonDeleted })}`);
    await db.close();
})().catch((error) => { console.error(error); process.exit(1); });
