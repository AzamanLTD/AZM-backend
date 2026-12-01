#!/usr/bin/env node
// Release installer for the native-GHS BusinessOrder columns and the native-GHS
// BusinessOrderItem line columns: the order currency contract, total and lines.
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
// SINGLE SOURCE OF TRUTH: the DDL itself is NOT restated here. This installer
// applies, in order,
//   1. prisma/sql/2026-11-15-business-order-currency-contract.sql      (the order)
//   2. prisma/sql/2026-11-28-business-order-item-currency-contract.sql (its lines)
// — the same files the real-PostgreSQL contract suites apply — so the release
// chain and the tests can never drift apart. Edit the .sql files, not this runner.
//
// LEGACY DATA: rows written before this overlay carry currency = NULL and a
// nominal amountUsdc; their lines carry unitPrice + lineTotal and no cedi
// values. They stay valid under the contract's constraints and are never
// relabelled as native GHS. A row may not hold cedi values in the USDC column,
// and may not hold both amounts.
//
// Idempotent: every statement in the SQL files is guarded, so re-running is a
// no-op. Mirrors install-business-price-overlay.js (PrismaClient + raw
// statements, fail-closed exit code).

const fs = require('fs');
const path = require('path');
const { PrismaClient } = require('@prisma/client');
const logger = require('../src/config/logger');

const prisma = new PrismaClient();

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
// the till by itself. Asks the catalogue first, so a re-run takes no lock.
const TILL_SWITCH = `DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = 'GlobalSettings' AND column_name = 'posCashTillEnabled'
  ) THEN
    ALTER TABLE "GlobalSettings" ADD COLUMN "posCashTillEnabled" BOOLEAN NOT NULL DEFAULT false;
  END IF;
END $$;`;

async function main() {
  for (const file of SQL_FILES) {
    for (const sql of statementsFromFile(file)) {
      try {
        await prisma.$executeRawUnsafe(sql);
      } catch (error) {
        logger.error(`[business-currency-overlay] statement failed (${path.basename(file)}): ${error.message}`);
        throw error;
      }
    }
  }
  await prisma.$executeRawUnsafe(WIDEN_CURRENCY);
  await prisma.$executeRawUnsafe(TILL_SWITCH);
  logger.info('[business-currency-overlay] BusinessOrder currency + amountGhs, BusinessOrderItem cedi line columns, their constraints, and the till switch (off) installed (idempotent)');
}

main()
  .catch((error) => {
    logger.error(`[business-currency-overlay] failed: ${error.message}`);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
