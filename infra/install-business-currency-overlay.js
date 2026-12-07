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
//   3. prisma/sql/2026-12-07-smart-escrow-currency-contract.sql        (the cedi
//      escrow that holds a cedi store order's payment, and its fee setting)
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
//   • ADD COLUMN IF NOT EXISTS "c" T     skipped when the column exists;
//   • ALTER COLUMN "c" TYPE VARCHAR(n)   skipped when it is already VARCHAR(n);
//   • ALTER COLUMN "c" DROP NOT NULL     skipped when it already admits NULL;
//   • ADD CONSTRAINT x CHECK (...)       skipped when x exists on the table WITH
//                                        THE SAME DEFINITION (see below);
//   • DROP CONSTRAINT IF EXISTS x        run only when x exists AND the file does
//                                        not add x back: the files use DROP+ADD as
//                                        "replace", and the runner keeps the one
//                                        in place instead.
// Each shape is matched to the END of the statement, so a statement with a
// second clause never passes as its first. A statement of any other shape
// stops the release: the runner cannot ask about it, so it will not run it blind.
//
// A SAME-NAMED CONSTRAINT WITH ANOTHER BODY STOPS THE RELEASE, before anything
// is changed. The body in the database (pg_get_constraintdef) is compared with
// the one this release means, worded by Postgres itself: the CHECK is added to
// an empty temporary copy of the table and read back. If they differ, the
// release names both and changes nothing. It does not replace the constraint
// itself: the one in place may be stricter on purpose, and a changed
// constraint takes a new name here. An operator drops the old one.
//
// LEGACY DATA: rows written before this overlay carry currency = NULL and a
// nominal amountUsdc; their lines carry unitPrice + lineTotal and no cedi
// values. They stay valid under the contract's constraints and are never
// relabelled as native GHS. A row may not hold cedi values in the USDC column,
// and may not hold both amounts.
//
// Every statement runs on its own, outside any transaction, except the
// definition probe, which runs in a transaction of its own on a temporary table.
// Mirrors install-business-price-overlay.js (PrismaClient + raw statements,
// fail-closed exit code) and install-marketplace-discovery-overlay.js (an index
// built CONCURRENTLY).

const fs = require('fs');
const path = require('path');
const logger = require('../src/config/logger');

const SQL_DIR = path.join(__dirname, '..', 'prisma', 'sql');
// Order first, then its lines: the line contract assumes the order contract.
const SQL_FILES = [
  path.join(SQL_DIR, '2026-11-15-business-order-currency-contract.sql'),
  path.join(SQL_DIR, '2026-11-28-business-order-item-currency-contract.sql'),
  // The escrow that holds a cedi order's payment (SmartEscrow currency,
  // amountGhs, feeGhs) and the per-currency escrow fee setting.
  path.join(SQL_DIR, '2026-12-07-smart-escrow-currency-contract.sql'),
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

const CONSTRAINT_SQL = `SELECT c.convalidated, pg_get_constraintdef(c.oid) AS def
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

// ── Comparing a constraint's body with the one this release means ─────────────
// Postgres rewords a CHECK when it stores it (casts, parentheses, ANY(ARRAY)),
// so the source text cannot be compared with pg_get_constraintdef. Instead the
// CHECK is added to an empty temporary copy of the table (LIKE copies the
// columns and their types, not the constraints) and read back: the same
// columns give the same wording. The copy is dropped when the probe's own
// transaction ends; the real table is only read (ACCESS SHARE).
const PROBE_TABLE = 'azm_constraint_probe';
const withoutNotValid = (def) => String(def).replace(/\s+NOT VALID\s*$/i, '').trim();

async function intendedCheckDef(client, table, name, body) {
  return client.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(`CREATE TEMP TABLE "${PROBE_TABLE}" (LIKE "${table}") ON COMMIT DROP`);
    await tx.$executeRawUnsafe(`ALTER TABLE "${PROBE_TABLE}" ADD CONSTRAINT "${name}" CHECK ${body}`);
    const rows = await tx.$queryRawUnsafe(
      `SELECT pg_get_constraintdef(c.oid) AS def FROM pg_constraint c WHERE c.conrelid = '"${PROBE_TABLE}"'::regclass AND c.conname = $1`,
      name,
    );
    return rows[0].def;
  });
}

/**
 * The constraint in place, or null when there is none. A constraint of that
 * name with another body stops the release, naming both.
 */
async function checkInPlace(client, { table, name, body }) {
  const found = await constraintOf(client, table, name);
  if (!found) return null;
  const intended = await intendedCheckDef(client, table, name, body);
  if (withoutNotValid(found.def) !== withoutNotValid(intended)) {
    throw new Error(`[business-currency-overlay] ${table}.${name} exists with another definition, so the release stops and changes nothing. `
      + `In the database: ${found.def}. This release: ${intended}. A changed constraint takes a new name; an operator drops the old one.`);
  }
  return found;
}

// ── Each statement shape the contract files use, and how to ask about it ──────
// Every pattern is anchored at both ends. `inPlace` answers true when running
// the statement would change nothing.

// A CHECK body is one parenthesised expression that runs to the end of the
// statement: `CHECK (a), ADD CONSTRAINT y CHECK (b)` ends in ')' too, but its
// first '(' closes before the end. Quoted text is skipped.
function wholeParenthesised(text) {
  if (!text.startsWith('(') || !text.endsWith(')')) return false;
  let depth = 0;
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "'") quoted = !quoted;
    else if (!quoted && ch === '(') depth += 1;
    else if (!quoted && ch === ')') {
      depth -= 1;
      if (depth === 0 && i !== text.length - 1) return false;
    }
  }
  return depth === 0 && !quoted;
}

const COLUMN_TYPE = '[A-Za-z]+(?:\\s*\\(\\s*\\d+(?:\\s*,\\s*\\d+)?\\s*\\))?';

const SHAPES = [
  {
    kind: 'add-column',
    pattern: new RegExp(`^ALTER TABLE "(\\w+)" ADD COLUMN IF NOT EXISTS "(\\w+)" ${COLUMN_TYPE}$`, 'i'),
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
    pattern: /^ALTER TABLE "(\w+)" ADD CONSTRAINT "?(\w+)"? CHECK (\([\s\S]*\))$/i,
    accept: (match) => wholeParenthesised(match[3]),
    inPlace: async (client, [, table, name, body]) => {
      const found = await checkInPlace(client, { table, name, body });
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
    if (match && (!shape.accept || shape.accept(match))) return { shape, match };
  }
  throw new Error(`[business-currency-overlay] cannot ask the catalogue about this statement, so it will not run it: ${sql.split('\n')[0]}`);
}

/** The CHECKs a list of statements adds, as { table, name, body }. */
function checksAddedBy(statements) {
  return statements.map(shapeOf)
    .filter(({ shape }) => shape.kind === 'add-check')
    .map(({ match }) => ({ table: match[1], name: match[2], body: match[3] }));
}

/** Compare every one of these CHECKs that already exists; a different body stops here. */
async function verifyChecksInPlace(client, checks) {
  for (const check of checks) {
    // eslint-disable-next-line no-await-in-loop
    await checkInPlace(client, check);
  }
}

/**
 * Apply one contract file through the catalogue. Every statement is classified,
 * and every constraint it adds that already exists is compared, BEFORE any of
 * them runs: an unknown shape or a different body stops the release with
 * nothing applied from that file. Returns what ran and what was already in place.
 */
async function applyContractFile(client, file) {
  const statements = statementsFromFile(file);
  const planned = statements.map((sql) => ({ sql, ...shapeOf(sql) }));
  const checks = checksAddedBy(statements);
  const addedInFile = new Set(checks.map((c) => `${c.table}.${c.name}`));
  await verifyChecksInPlace(client, checks);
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

// The cedi store purchase switch (GlobalSettings.nativeGhsPurchaseEnabled,
// schema.prisma): off unless an admin turns it on, so installing the cedi
// escrow columns never opens cedi purchases by itself.
const NATIVE_GHS_PURCHASE_SWITCH = `DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = 'GlobalSettings' AND column_name = 'nativeGhsPurchaseEnabled'
  ) THEN
    ALTER TABLE "GlobalSettings" ADD COLUMN "nativeGhsPurchaseEnabled" BOOLEAN NOT NULL DEFAULT false;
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

// The currency of a flat tax amount, GHS or USDC. NULL means not stated: such
// a preset applies in the sale's own currency, marked currencyAssumed
// (services/businessOS/saleTax.js). Its CHECK is ck_businesstaxpreset_currency_allowed below.
const TAX_PRESET_CURRENCY = `DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = 'BusinessTaxPreset' AND column_name = 'currency'
  ) THEN
    ALTER TABLE "BusinessTaxPreset" ADD COLUMN "currency" VARCHAR(8);
  END IF;
END $$;`;

const GUARDED_BLOCKS = Object.freeze([
  ['widen currency', WIDEN_CURRENCY],
  ['till switch', TILL_SWITCH],
  ['walk-in customer', WALK_IN_CUSTOMER],
  ['tax preset currency', TAX_PRESET_CURRENCY],
  ['native GHS purchase switch', NATIVE_GHS_PURCHASE_SWITCH],
]);

// ── Walk-in sales: exactly once per (business, key), at the database ──────────
// The scoped unique (businessProfileId, customerId, idempotencyKey) treats NULLs
// as distinct, so it does not hold for a sale with no customer. No row has a
// NULL customer before this release, so building it cannot fail on old data.
// Built CONCURRENTLY, so order writes go on during the build. CONCURRENTLY
// cannot run inside a transaction block: it is one autocommitted statement
// ($executeRawUnsafe, no $transaction), after asking to_regclass for the index.
// A failed concurrent build leaves an INVALID index that IF NOT EXISTS would
// skip forever: it is dropped (concurrently) and built again.
const WALK_IN_KEY_INDEX = 'BusinessOrder_walkIn_businessProfileId_idempotencyKey_key';
const WALK_IN_INDEX_SHAPE = 'USING btree ("businessProfileId", "idempotencyKey") WHERE (("customerId" IS NULL) AND ("idempotencyKey" IS NOT NULL))';
const WALK_IN_INDEX_SQL = `CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "${WALK_IN_KEY_INDEX}" ON "BusinessOrder" ("businessProfileId", "idempotencyKey") WHERE "customerId" IS NULL AND "idempotencyKey" IS NOT NULL`;
const INDEX_STATE_SQL = `SELECT i.indisvalid AS valid, i.indisunique AS "unique", pg_get_indexdef(i.indexrelid) AS def
  FROM pg_index i WHERE i.indexrelid = to_regclass($1)`;

async function walkInIndexState(client) {
  const rows = await client.$queryRawUnsafe(INDEX_STATE_SQL, `"${WALK_IN_KEY_INDEX}"`);
  return rows && rows[0] ? rows[0] : null;
}

async function ensureWalkInIndex(client) {
  const state = await walkInIndexState(client);
  if (state && state.valid) {
    if (!state.unique || !String(state.def).endsWith(WALK_IN_INDEX_SHAPE)) {
      throw new Error(`[business-currency-overlay] ${WALK_IN_KEY_INDEX} exists with another definition, so the release stops: ${state.def}`);
    }
    return 'kept';
  }
  if (state) {
    logger.warn(`[business-currency-overlay] ${WALK_IN_KEY_INDEX} is INVALID (a failed concurrent build): dropping and building it again`);
    await client.$executeRawUnsafe(`DROP INDEX CONCURRENTLY IF EXISTS "${WALK_IN_KEY_INDEX}"`);
  }
  await client.$executeRawUnsafe(WALK_IN_INDEX_SQL);
  const after = await walkInIndexState(client);
  if (!after || !after.valid) {
    throw new Error(`[business-currency-overlay] ${WALK_IN_KEY_INDEX} is not valid after a concurrent build: two walk-in sales may share a business and key`);
  }
  return state ? 'rebuilt' : 'created';
}

// ── CHECKs added NOT VALID, then validated ────────────────────────────────────
// Added NOT VALID (no scan, so old rows cannot stop the release), then
// validated in a statement of its own, so the scan runs under VALIDATE's
// SHARE UPDATE EXCLUSIVE lock (writes go on), not under the ADD's exclusive
// one. Old rows that break one leave it NOT VALID (it still refuses every new
// or changed row) with a warning, instead of failing the release; the next
// release tries again once they are corrected. Compared by body like the rest.
const QUANTITY_CHECK = 'ck_businessorderitem_quantity_positive';
const TAX_CURRENCY_CHECK = 'ck_businesstaxpreset_currency_allowed';
const LATER_VALIDATED_CHECKS = Object.freeze([
  // A line sells at least one of something.
  { table: 'BusinessOrderItem', name: QUANTITY_CHECK, body: '("quantity" > 0)' },
  // A flat tax amount is in a currency the platform settles, or none stated.
  { table: 'BusinessTaxPreset', name: TAX_CURRENCY_CHECK, body: `("currency" IS NULL OR "currency" IN ('GHS', 'USDC'))` },
]);

const isCheckViolation = (error) => error?.meta?.code === '23514'
  || /\b23514\b|is violated by some row/i.test(String(error?.message || ''));

async function ensureLaterValidatedCheck(client, check) {
  const { table, name, body } = check;
  const found = await checkInPlace(client, check);
  if (found && found.convalidated !== false) return 'kept';
  if (!found) await client.$executeRawUnsafe(`ALTER TABLE "${table}" ADD CONSTRAINT "${name}" CHECK ${body} NOT VALID`);
  try {
    await client.$executeRawUnsafe(`ALTER TABLE "${table}" VALIDATE CONSTRAINT "${name}"`);
  } catch (error) {
    if (!isCheckViolation(error)) throw error;
    logger.warn(`[business-currency-overlay] ${table}.${name} refuses new rows but is NOT VALIDATED: existing rows break it. Correct them; the next release validates it.`);
    return 'not-validated';
  }
  return found ? 'validated' : 'added';
}

async function install(client) {
  const report = [];
  // Before anything changes: every constraint this release would add that is
  // already in place must have the body this release means.
  await verifyChecksInPlace(client, [
    ...SQL_FILES.flatMap((file) => checksAddedBy(statementsFromFile(file))),
    ...LATER_VALIDATED_CHECKS,
  ]);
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
  report.push(`${WALK_IN_KEY_INDEX}: ${await ensureWalkInIndex(client)}`);
  for (const check of LATER_VALIDATED_CHECKS) {
    // eslint-disable-next-line no-await-in-loop
    report.push(`${check.table}.${check.name}: ${await ensureLaterValidatedCheck(client, check)}`);
  }
  return report;
}

async function main() {
  const { PrismaClient } = require('@prisma/client');
  const prisma = new PrismaClient();
  try {
    const report = await install(prisma);
    for (const line of report) logger.info(`[business-currency-overlay] ${line}`);
    logger.info('[business-currency-overlay] BusinessOrder currency + amountGhs, BusinessOrderItem cedi line columns, their constraints, the till switch (off), walk-in sales, positive line quantities, the tax preset currency, the cedi escrow columns and the cedi purchase switch (off) installed (idempotent)');
  } catch (error) {
    logger.error(`[business-currency-overlay] failed: ${error.message}`);
    // The logger is silent under NODE_ENV=test and may be quiet elsewhere: why
    // the release stopped is always written where the runner can read it.
    process.stderr.write(`[business-currency-overlay] failed: ${error.message}\n`);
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
  WALK_IN_INDEX_SQL,
  QUANTITY_CHECK,
  TAX_CURRENCY_CHECK,
  LATER_VALIDATED_CHECKS,
  PROBE_TABLE,
};
