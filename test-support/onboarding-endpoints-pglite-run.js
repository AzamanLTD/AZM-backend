// Driver for __tests__/onboarding-endpoints-ddl.pglite.test.js. Runs in its own
// Node process because PGlite loads its engine with a dynamic import that Jest's
// module sandbox refuses without --experimental-vm-modules. Builds "User" and
// "GlobalSettings" as production has them today (none of the new columns, no
// HandleHold table), applies the installer's statements and, on a second copy,
// the migration file, and prints what it saw as one JSON object. Never touches a
// real database: PGlite is Postgres in memory.
'use strict';
const fs = require('fs');
const path = require('path');
const { PGlite } = require('@electric-sql/pglite');
const { ONBOARDING_ENDPOINTS_DDL } = require('../infra/lib/onboardingEndpointsDdl');

const MIGRATION = fs.readFileSync(path.join(__dirname, '..', 'prisma', 'migrations', '20261214120000_onboarding_endpoints', 'migration.sql'), 'utf8');

const BEFORE = `CREATE TABLE "User" (id serial PRIMARY KEY, username text NOT NULL UNIQUE, email text NOT NULL UNIQUE, "referredByCode" text);
  CREATE TABLE "GlobalSettings" (id integer PRIMARY KEY DEFAULT 1, "updatedAt" timestamp NOT NULL);
  INSERT INTO "User" (username, email, "referredByCode") VALUES ('Old_One', 'a@x.test', 'AMA10'), ('Old_Two', 'b@x.test', NULL);
  INSERT INTO "GlobalSettings" (id, "updatedAt") VALUES (1, now());`;

const NEW_USER = ['howHeard', 'howHeardDetail', 'onboardingInterests', 'referredByUserId', 'referralAppliedAt'];
const columns = async (db) => (await db.query(
  `SELECT table_name, column_name, data_type, character_maximum_length, is_nullable, column_default
     FROM information_schema.columns
    WHERE table_schema = current_schema()
      AND ((table_name = 'User' AND column_name = ANY($1)) OR (table_name = 'GlobalSettings' AND column_name = 'referralApplyWindowDays')
           OR table_name = 'HandleHold')
    ORDER BY table_name, column_name`, [NEW_USER])).rows;
const indexes = async (db) => (await db.query(
  `SELECT indexname, indexdef FROM pg_indexes WHERE tablename = 'HandleHold' ORDER BY indexname`)).rows;
const oldRows = async (db) => (await db.query(`SELECT id, username, email, "referredByCode" FROM "User" ORDER BY id`)).rows;

(async () => {
  const out = {};

  const a = new PGlite();
  await a.exec(BEFORE);
  out.columnsBefore = await columns(a);
  for (const s of ONBOARDING_ENDPOINTS_DDL) await a.exec(s);
  out.columnsAfter = await columns(a);
  out.indexesAfter = await indexes(a);
  out.usersAfter = await oldRows(a);
  out.windowAfter = (await a.query(`SELECT "referralApplyWindowDays" FROM "GlobalSettings" WHERE id = 1`)).rows[0];
  out.newUserCells = (await a.query(`SELECT "howHeard", "howHeardDetail", "onboardingInterests", "referredByUserId", "referralAppliedAt" FROM "User" ORDER BY id`)).rows;
  for (const s of ONBOARDING_ENDPOINTS_DDL) await a.exec(s); // second run
  out.columnsSecondRun = await columns(a);
  out.indexesSecondRun = await indexes(a);

  // The hold table's unique indexes, and a JSON interests value.
  await a.query(`INSERT INTO "HandleHold" (id, handle, "handleKey", "deviceId", "expiresAt") VALUES ('h1', 'Kofi', 'kofi', 'device_AAAAAAAAAAAAAAAA', now())`);
  try { await a.query(`INSERT INTO "HandleHold" (id, handle, "handleKey", "deviceId", "expiresAt") VALUES ('h2', 'KOFI', 'kofi', 'device_BBBBBBBBBBBBBBBB', now())`); out.dupHandle = 'accepted'; }
  catch (e) { out.dupHandle = String(e.message); }
  try { await a.query(`INSERT INTO "HandleHold" (id, handle, "handleKey", "deviceId", "expiresAt") VALUES ('h3', 'Ama', 'ama', 'device_AAAAAAAAAAAAAAAA', now())`); out.dupDevice = 'accepted'; }
  catch (e) { out.dupDevice = String(e.message); }
  try { await a.query(`UPDATE "User" SET "howHeard" = '${'X'.repeat(25)}' WHERE id = 1`); out.howHeardTooLong = 'accepted'; }
  catch (e) { out.howHeardTooLong = String(e.message); }
  await a.query(`UPDATE "User" SET "onboardingInterests" = '["EAT","RIDE"]'::jsonb, "howHeard" = 'CREATOR' WHERE id = 1`);
  out.written = (await a.query(`SELECT "howHeard", "onboardingInterests" FROM "User" WHERE id = 1`)).rows[0];
  await a.close();

  const b = new PGlite();
  await b.exec(BEFORE);
  await b.exec(MIGRATION);
  out.migrationColumns = await columns(b);
  out.migrationIndexes = await indexes(b);
  await b.exec(MIGRATION);
  out.migrationColumnsSecondRun = await columns(b);
  out.migrationUsers = await oldRows(b);
  out.migrationWindow = (await b.query(`SELECT "referralApplyWindowDays" FROM "GlobalSettings" WHERE id = 1`)).rows[0];
  await b.close();

  process.stdout.write(`RESULT ${JSON.stringify(out)}\n`);
})().catch((e) => { process.stderr.write(`${e.stack}\n`); process.exit(1); });
