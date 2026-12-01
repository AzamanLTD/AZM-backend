#!/usr/bin/env node
// Release installer for the native-GHS BusinessOrder columns and the native-GHS
// BusinessOrderItem line columns: the order currency contract, total and lines.
// It also carries the till's own schema: the owner's switch, walk-in sales with
// no customer and their exactly-once key, positive line quantities, and the
// currency of a flat tax preset.
//
// WHY THIS EXISTS: prisma/schema.prisma declares BusinessOrder.currency,
// BusinessOrder.amountGhs and a nullable amountUsdc, and
// src/lib/businessOrderCurrency.js enforces the pairing in the service layer.
// It also declares BusinessOrderItem.unitPriceGhs / lineTotalGhs with nullable
// unitPrice / lineTotal, which is where a cedi till sale writes its lines.
// But service-layer enforcement is not the authority, and under this
// repository's release model the only production DDL path is the overlay
// installers run by `npm run release` — `prisma db push` is a dev/test path and
// creates no CHECK constraints. Without this installer production has no
// currency column at all and a GHS order has nowhere to put a cedi amount.
//
// RUN IT BEFORE THE CODE SERVES TRAFFIC. Prisma selects every declared column
// whenever it reads or writes a row, so until the columns exist every order and
// order-line read fails, not only a cedi sale. The till additionally checks for
// the line columns itself and refuses a new sale (POS_SETTLEMENT_NOT_ENABLED,
// nothing written) while they are missing.
//
// SINGLE SOURCE OF TRUTH: the currency contract is NOT restated here. This
// installer applies, in order,
//   1. prisma/sql/2026-11-15-business-order-currency-contract.sql      (the order)
//   2. prisma/sql/2026-11-28-business-order-item-currency-contract.sql (its lines)
// — the same files the real-PostgreSQL contract suites apply — so the release
// chain and the tests can never drift apart. Edit the .sql files, not this runner.
//
// A RE-RUN TAKES NO LOCK. Applied as written, those files re-scan and lock the
// two tables on every release: each `DROP CONSTRAINT IF EXISTS` + `ADD
// CONSTRAINT ... CHECK` pair takes an ACCESS EXCLUSIVE lock and re-checks every
// row (five full scans), and every `ADD COLUMN IF NOT EXISTS`, `ALTER COLUMN
// ... TYPE` and `DROP NOT NULL` takes an ACCESS EXCLUSIVE lock even when there
// is nothing to change. So the runner asks the catalogue (information_schema,
// pg_constraint) before each statement and skips what is already in place:
//   • ADD COLUMN IF NOT EXISTS "c"       skipped when the column exists;
//   • ALTER COLUMN "c" TYPE VARCHAR(n)   skipped when it is already VARCHAR(n);
//   • ALTER COLUMN "c" DROP NOT NULL     skipped when it already admits NULL;
//   • ADD CONSTRAINT x CHECK (...)       skipped when x exists on the table;
//   • DROP CONSTRAINT IF EXISTS x        run only when x exists AND the file does
//                                        not add x back: the files use DROP+ADD as
//                                        "replace", and the runner keeps the one
//                                        in place instead.
// A statement of any other shape stops the release: the runner cannot ask about
// it, so it will not run it blind. A constraint whose definition changes must
// therefore get a NEW name; the old one is then dropped by name.
//
// LEGACY DATA: rows written before this overlay carry currency = NULL and a
// nominal amountUsdc; their lines carry unitPrice + lineTotal and no cedi
// values. They stay valid under the contract's constraints and are never
// relabelled as native GHS. A row may not hold cedi values in the USDC column,
// and may not hold both amounts.
//
// Mirrors install-business-price-overlay.js (PrismaClient + raw statements,
// fail-closed exit code).

const fs = require('fs');
const path = require('path');
const logger = require('../src/config/logger');

const SQL_DIR = path.join(__dirname, '..', 'prisma', 'sql');
// Order first, then its lines: the line contract assumes the order contract.
const SQL_FILES = [
  path.join(SQL_DIR, '2026-11-15-business-order-currency-contract.sql'),
  path.join(SQL_DIR, '2026-11-28-business-order-item-currency-contract.sql'),
];

// Strip comment lines BEFORE splitting: a comment may legitimately contain a
// semicolon, and splitting first produces "unterminated quoted string".
function statementsFromFile(file) {
  const raw = fs.readFileSync(file, 'utf8');
  return raw
    .split('\n')
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n')
    .split(';')
    .map((statement) => statement.trim())
    .filter(Boolean);
}

// ── What the catalogue says ──────────────────────────────────────────────────
const COLUMN_SQL = `SELECT data_type, character_maximum_length, is_nullable
  FROM information_schema.columns
  WHERE table_schema = current_schema() AND table_name = $1 AND column_name = $2`;

const CONSTRAINT_SQL = `SELECT c.convalidated
  FROM pg_constraint c
  JOIN pg_class t ON t.oid = c.conrelid
  JOIN pg_namespace n ON n.oid = t.relnamespace
  WHERE n.nspname = current_schema() AND t.relname = $1 AND c.conname = $2`;

async function columnOf(client, table, column) {
  const rows = await client.$queryRawUnsafe(COLUMN_SQL, table, column);
  return rows && rows[0] ? rows[0] : null;
}

async function constraintOf(client, table, name) {
  const rows = await client.$queryRawUnsafe(CONSTRAINT_SQL, table, name);
  return rows && rows[0] ? rows[0] : null;
}

// ── Each statement shape the contract files use, and how to ask about it ──────
// `inPlace` answers true when running the statement would change nothing.
const SHAPES = [
  {
    kind: 'add-column',
    pattern: /^ALTER TABLE "(\w+)" ADD COLUMN IF NOT EXISTS "(\w+)"\s/i,
    inPlace: async (client, [, table, column]) => Boolean(await columnOf(client, table, column)),
  },
  {
    kind: 'column-type',
    pattern: /^ALTER TABLE "(\w+)" ALTER COLUMN "(\w+)" TYPE VARCHAR\((\d+)\)$/i,
    inPlace: async (client, [, table, column, length]) => {
      const col = await columnOf(client, table, column);
      return Boolean(col) && col.data_type === 'character varying'
        && Number(col.character_maximum_length) === Number(length);
    },
  },
  {
    kind: 'drop-not-null',
    pattern: /^ALTER TABLE "(\w+)" ALTER COLUMN "(\w+)" DROP NOT NULL$/i,
    inPlace: async (client, [, table, column]) => {
      const col = await columnOf(client, table, column);
      return Boolean(col) && col.is_nullable === 'YES';
    },
  },
  {
    kind: 'drop-constraint',
    pattern: /^ALTER TABLE "(\w+)" DROP CONSTRAINT IF EXISTS "?(\w+)"?$/i,
    // Run only to remove a constraint the file does not add back.
    inPlace: async (client, [, table, name], { addedInFile }) => addedInFile.has(`${table}.${name}`)
      || !(await constraintOf(client, table, name)),
  },
  {
    kind: 'add-check',
    pattern: /^ALTER TABLE "(\w+)" ADD CONSTRAINT "?(\w+)"? CHECK\b/i,
    inPlace: async (client, [, table, name]) => {
      const found = await constraintOf(client, table, name);
      if (found && found.convalidated === false) {
        logger.warn(`[business-currency-overlay] ${table}.${name} is in place but NOT VALIDATED`);
      }
      return Boolean(found);
    },
  },
];

/** The shape of one contract statement, or a refusal to run it blind. */
function shapeOf(sql) {
  for (const shape of SHAPES) {
    const match = sql.match(shape.pattern);
    if (match) return { shape, match };
  }
  throw new Error(`[business-currency-overlay] cannot ask the catalogue about this statement, so it will not run it: ${sql.split('\n')[0]}`);
}

/** Constraints a file adds, as "Table.name": its DROP of the same name is a replace. */
function constraintsAddedBy(statements) {
  const added = new Set();
  for (const sql of statements) {
    const { shape, match } = shapeOf(sql);
    if (shape.kind === 'add-check') added.add(`${match[1]}.${match[2]}`);
  }
  return added;
}

/**
 * Apply one contract file through the catalogue. Every statement is classified
 * BEFORE any of them runs, so an unknown shape stops the release with nothing
 * applied from that file. Returns what ran and what was already in place.
 */
async function applyContractFile(client, file) {
  const statements = statementsFromFile(file);
  const addedInFile = constraintsAddedBy(statements);
  const planned = statements.map((sql) => ({ sql, ...shapeOf(sql) }));
  const ran = [];
  const skipped = [];
  for (const { sql, shape, match } of planned) {
    // eslint-disable-next-line no-await-in-loop
    if (await shape.inPlace(client, match, { addedInFile })) {
      skipped.push(sql);
      continue;
    }
    try {
      // eslint-disable-next-line no-await-in-loop
      await client.$executeRawUnsafe(sql);
    } catch (error) {
      logger.error(`[business-currency-overlay] statement failed (${path.basename(file)}): ${error.message}`);
      throw error;
    }
    ran.push(sql);
  }
  return { ran, skipped };
}

// ── Guarded DDL kept out of the shared .sql files ─────────────────────────────
// Each block asks the catalogue first, so a re-run takes no lock. They are DO
// blocks, which the .sql files cannot hold (the runner splits them on ';').

// Defensive widening, kept out of the shared .sql file so that file stays a pure
// statement of the contract. An earlier shape declared VARCHAR(3), which cannot
// hold "USDC" (4 chars). A no-op when the width already matches, and skipped
// entirely when the column does not exist yet (the .sql file creates it).
const WIDEN_CURRENCY = `DO $$ BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_name = 'BusinessOrder' AND column_name = 'currency'
      AND character_maximum_length = 3
  ) THEN
    ALTER TABLE "BusinessOrder" ALTER COLUMN "currency" TYPE VARCHAR(8);
  END IF;
END $$;`;

// The till's switch (GlobalSettings.posCashTillEnabled, schema.prisma): off
// unless the owner turns it on, so installing the till's columns never opens
// the till by itself.
const TILL_SWITCH = `DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = 'GlobalSettings' AND column_name = 'posCashTillEnabled'
  ) THEN
    ALTER TABLE "GlobalSettings" ADD COLUMN "posCashTillEnabled" BOOLEAN NOT NULL DEFAULT false;
  END IF;
END $$;`;

// A walk-in till sale belongs to no one: BusinessOrder.customerId admits NULL.
// The column must exist (every order has had it); a missing one stops the
// release rather than being skipped.
const WALK_IN_CUSTOMER = `DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = 'BusinessOrder' AND column_name = 'customerId'
  ) THEN
    RAISE EXCEPTION 'BusinessOrder.customerId does not exist';
  END IF;
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = 'BusinessOrder' AND column_name = 'customerId'
      AND is_nullable = 'NO'
  ) THEN
    ALTER TABLE "BusinessOrder" ALTER COLUMN "customerId" DROP NOT NULL;
  END IF;
END $$;`;

// Exactly once per (business, key) for walk-in sales. The scoped unique
// (businessProfileId, customerId, idempotencyKey) treats NULLs as distinct, so
// it does not hold for a sale with no customer. No row has a NULL customer
// before this release, so building it cannot fail on old data.
const WALK_IN_KEY_INDEX = 'BusinessOrder_walkIn_businessProfileId_idempotencyKey_key';
const WALK_IN_IDEMPOTENCY = `DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = current_schema() AND c.relname = '${WALK_IN_KEY_INDEX}'
  ) THEN
    CREATE UNIQUE INDEX "${WALK_IN_KEY_INDEX}" ON "BusinessOrder" ("businessProfileId", "idempotencyKey")
      WHERE "customerId" IS NULL AND "idempotencyKey" IS NOT NULL;
  END IF;
END $$;`;

// A line sells at least one of something. Added NOT VALID (no scan, so old rows
// cannot stop the release), then validated in its own statement: a separate
// transaction, so the scan does not run under the ADD's exclusive lock.
const QUANTITY_CHECK = 'ck_businessorderitem_quantity_positive';
const QUANTITY_CHECK_EXISTS = `SELECT 1 FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = current_schema() AND t.relname = 'BusinessOrderItem' AND c.conname = '${QUANTITY_CHECK}'`;
const QUANTITY_POSITIVE_ADD = `DO $$ BEGIN
  IF NOT EXISTS (${QUANTITY_CHECK_EXISTS}) THEN
    ALTER TABLE "BusinessOrderItem" ADD CONSTRAINT ${QUANTITY_CHECK} CHECK ("quantity" > 0) NOT VALID;
  END IF;
END $$;`;
// Old rows that break it leave it NOT VALID (it still refuses every new or
// changed row) with a warning, instead of failing the release; the next release
// tries again once they are corrected.
const QUANTITY_POSITIVE_VALIDATE = `DO $$ BEGIN
  IF EXISTS (${QUANTITY_CHECK_EXISTS} AND NOT c.convalidated) THEN
    BEGIN
      ALTER TABLE "BusinessOrderItem" VALIDATE CONSTRAINT ${QUANTITY_CHECK};
    EXCEPTION WHEN check_violation THEN
      RAISE WARNING '${QUANTITY_CHECK} is not validated: existing BusinessOrderItem rows have quantity <= 0';
    END;
  END IF;
END $$;`;

// The currency of a flat tax amount. NULL means not stated, and such a preset
// is never applied to a sale (services/businessOS/saleTax.js).
const TAX_PRESET_CURRENCY = `DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = 'BusinessTaxPreset' AND column_name = 'currency'
  ) THEN
    ALTER TABLE "BusinessTaxPreset" ADD COLUMN "currency" VARCHAR(8);
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = current_schema() AND t.relname = 'BusinessTaxPreset' AND c.conname = 'ck_businesstaxpreset_currency_allowed'
  ) THEN
    ALTER TABLE "BusinessTaxPreset" ADD CONSTRAINT ck_businesstaxpreset_currency_allowed
      CHECK ("currency" IS NULL OR "currency" IN ('GHS', 'USDC'));
  END IF;
END $$;`;

const GUARDED_BLOCKS = Object.freeze([
  ['widen currency', WIDEN_CURRENCY],
  ['till switch', TILL_SWITCH],
  ['walk-in customer', WALK_IN_CUSTOMER],
  ['walk-in idempotency', WALK_IN_IDEMPOTENCY],
  ['line quantity check', QUANTITY_POSITIVE_ADD],
  ['line quantity validation', QUANTITY_POSITIVE_VALIDATE],
  ['tax preset currency', TAX_PRESET_CURRENCY],
]);

async function install(client) {
  const report = [];
  for (const file of SQL_FILES) {
    // eslint-disable-next-line no-await-in-loop
    const { ran, skipped } = await applyContractFile(client, file);
    report.push(`${path.basename(file)}: ${ran.length} applied, ${skipped.length} already in place`);
  }
  for (const [label, sql] of GUARDED_BLOCKS) {
    try {
      // eslint-disable-next-line no-await-in-loop
      await client.$executeRawUnsafe(sql);
    } catch (error) {
      logger.error(`[business-currency-overlay] ${label} failed: ${error.message}`);
      throw error;
    }
  }
  // A RAISE WARNING does not reach this process: ask instead, and say so.
  const quantity = await constraintOf(client, 'BusinessOrderItem', QUANTITY_CHECK);
  if (quantity && quantity.convalidated === false) {
    logger.warn(`[business-currency-overlay] ${QUANTITY_CHECK} refuses new lines but is NOT VALIDATED: existing BusinessOrderItem rows have quantity <= 0. Correct them; the next release validates it.`);
  }
  return report;
}

async function main() {
  const { PrismaClient } = require('@prisma/client');
  const prisma = new PrismaClient();
  try {
    const report = await install(prisma);
    for (const line of report) logger.info(`[business-currency-overlay] ${line}`);
    logger.info('[business-currency-overlay] BusinessOrder currency + amountGhs, BusinessOrderItem cedi line columns, their constraints, the till switch (off), walk-in sales, positive line quantities and the tax preset currency installed (idempotent)');
  } catch (error) {
    logger.error(`[business-currency-overlay] failed: ${error.message}`);
    process.exitCode = 1;
  } finally {
    await prisma.$disconnect();
  }
}

if (require.main === module) main();

module.exports = {
  SQL_FILES,
  statementsFromFile,
  shapeOf,
  applyContractFile,
  install,
  GUARDED_BLOCKS,
  WALK_IN_KEY_INDEX,
  QUANTITY_CHECK,
};
