'use strict';
/**
 * Runs the privacy choices migration, exactly as written, on an in-memory
 * PostgreSQL engine and prints what it made. A child process of
 * __tests__/privacy-choices.test.js; it never connects to a database.
 */
const fs = require('node:fs');
const path = require('node:path');

const MIGRATION = path.join(__dirname, '../prisma/migrations/20261224230000_privacy_choices/migration.sql');
// The choice added later, with the tables it is about.
const ADDED = path.join(__dirname, '../prisma/migrations/20261224235700_item_interest/migration.sql');

(async () => {
    const { PGlite } = await import('@electric-sql/pglite');
    const db = new PGlite();
    await db.exec('CREATE TABLE "User" ("id" INTEGER PRIMARY KEY); INSERT INTO "User" VALUES (1), (2);');
    await db.exec('CREATE TABLE "BusinessProduct" ("id" TEXT PRIMARY KEY)');
    await db.exec(fs.readFileSync(MIGRATION, 'utf8'));
    await db.exec(fs.readFileSync(ADDED, 'utf8'));
    const rows = async (sql) => (await db.query(sql)).rows;

    const columns = await rows(`SELECT column_name AS name, is_nullable AS nullable FROM information_schema.columns
        WHERE table_name = 'PrivacyChoice' ORDER BY ordinal_position`);
    const audience = (await rows(`SELECT unnest(enum_range(NULL::"PrivacyAudience"))::text AS v`)).map((r) => r.v);
    await db.exec('INSERT INTO "PrivacyChoice" ("userId", "updatedAt") VALUES (1, now())');
    const [{ userId, updatedAt, ...defaults }] = await rows('SELECT * FROM "PrivacyChoice"');
    const refused = (sql) => db.query(sql).then(() => 'accepted', (error) => error.code);
    const second = await refused('INSERT INTO "PrivacyChoice" ("userId", "updatedAt") VALUES (1, now())');
    const nobody = await refused('INSERT INTO "PrivacyChoice" ("userId", "updatedAt") VALUES (9, now())');
    await db.exec('DELETE FROM "User" WHERE "id" = 1');
    const leftAfterUser = (await rows('SELECT 1 FROM "PrivacyChoice"')).length;
    console.log(`RESULT ${JSON.stringify({ columns, audience, defaults, second, nobody, leftAfterUser })}`);
    await db.close();
})().catch((error) => { console.error(error); process.exit(1); });
