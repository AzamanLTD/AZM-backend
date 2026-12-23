// Driver for __tests__/brand-colours-ddl.pglite.test.js. Runs in its own Node
// process because PGlite loads its engine with a dynamic import that Jest's
// module sandbox refuses without --experimental-vm-modules. Builds
// BusinessProfile as production has it today (no brand colour columns), applies
// the installer's statements and, on a second copy, the migration file, and
// prints what it saw as one JSON object. Never touches a real database: PGlite
// is Postgres in memory.
'use strict';
const fs = require('fs');
const path = require('path');
const { PGlite } = require('@electric-sql/pglite');
const { BRAND_COLOURS_DDL } = require('../infra/lib/brandColoursDdl');

const MIGRATION = fs.readFileSync(path.join(__dirname, '..', 'prisma', 'migrations', '20261214100000_brand_colours', 'migration.sql'), 'utf8');

const BEFORE = `CREATE TABLE "BusinessProfile" (id serial PRIMARY KEY, "businessName" text NOT NULL,
    "adAccentColor" VARCHAR(7));
  INSERT INTO "BusinessProfile" ("businessName", "adAccentColor") VALUES ('Old Shop', '#FFAA00'), ('Plain Shop', NULL);`;

const columns = async (db) => (await db.query(
  `SELECT column_name, data_type, character_maximum_length, is_nullable, column_default
     FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = 'BusinessProfile' AND column_name LIKE 'brand%'
    ORDER BY column_name`)).rows;
const rows = async (db) => (await db.query(`SELECT * FROM "BusinessProfile" ORDER BY id`)).rows;

(async () => {
  const out = {};

  // A: the installer's statements, each on its own (autocommit).
  const a = new PGlite();
  await a.exec(BEFORE);
  out.columnsBefore = await columns(a);
  out.rowsBefore = await rows(a);
  for (const s of BRAND_COLOURS_DDL) await a.exec(s);
  out.columnsAfter = await columns(a);
  out.rowsAfter = await rows(a);
  for (const s of BRAND_COLOURS_DDL) await a.exec(s); // second run
  out.columnsAfterSecondRun = await columns(a);
  out.rowsAfterSecondRun = await rows(a);
  await a.query(`UPDATE "BusinessProfile" SET "brandAccentColor" = '#1E6FD9' WHERE id = 1`);
  out.written = (await a.query(`SELECT "brandAccentColor", "brandNeutralColor" FROM "BusinessProfile" WHERE id = 1`)).rows[0];
  try { await a.query(`UPDATE "BusinessProfile" SET "brandNeutralColor" = '#1234567' WHERE id = 1`); out.tooLong = 'accepted'; }
  catch (e) { out.tooLong = String(e.message); }
  await a.close();

  // B: the migration file, twice.
  const b = new PGlite();
  await b.exec(BEFORE);
  await b.exec(MIGRATION);
  out.migrationColumns = await columns(b);
  await b.exec(MIGRATION);
  out.migrationColumnsSecondRun = await columns(b);
  out.migrationRows = await rows(b);
  await b.close();

  process.stdout.write(`RESULT ${JSON.stringify(out)}\n`);
})().catch((e) => { process.stderr.write(`${e.stack}\n`); process.exit(1); });
