// infra/lib/tableScanDdl.js
// =============================================================================
// Table QR dine-in (2026-12-07).
//
// A customer scans the QR code on a restaurant table and opens (or rejoins) a
// cedi tab at that table from the Azaman app. This adds:
//
//   • BusinessTable."scanToken" VARCHAR(64), nullable, UNIQUE: the random
//     token printed in the table's QR code. It is never derived from the
//     table id. NULL until staff first read the table's QR payload.
//   • BusinessProfile."selfServiceDineIn" and "acceptsReservations",
//     BOOLEAN NOT NULL DEFAULT false: the restaurant opts in to table QR
//     ordering, and to showing Book in the app. Every existing business
//     starts with both off.
//   • DineInTab."openedVia" VARCHAR(20), nullable: NULL for a staff-opened tab
//     (every existing row) or 'TABLE_QR' for a customer-opened one, with a
//     CHECK that a TABLE_QR tab has a customer and a table.
//
// One active tab per table is already a database rule
// (DineInTab_active_tab_per_table_key, install-business-os-overlay.js); a
// customer's double tap converges on that index and on the table row lock the
// join route takes, so no further index is needed here.
//
// Applied by infra/install-business-os-overlay.js, which runs in the release
// chain AND at every boot (src/boot/businessOS.js). As in walkInTabDdl.js,
// every step reads the catalogue first and changes only what is missing, so
// on a converged database these statements take no lock on any table; a step
// that does alter a table waits at most LOCK_TIMEOUT for its lock.
//
// Each NOT NULL DEFAULT false column is added in one statement, which
// PostgreSQL 11+ applies without rewriting the table. Names match what
// `prisma db push` gives the same schema, so the two paths converge.
//
// Same DDL as prisma/migrations/20261207180000_table_qr_dine_in.
// =============================================================================
'use strict';

const { LOCK_TIMEOUT } = require('./walkInTabDdl');

const LIMIT_LOCK_WAIT = `PERFORM set_config('lock_timeout', '${LOCK_TIMEOUT}', true);`;

const columnMissing = (table, column) => `NOT EXISTS (SELECT 1 FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = '${table}' AND column_name = '${column}')`;

const TABLE_SCAN_DDL = Object.freeze([
    `DO $$ BEGIN
    IF ${columnMissing('BusinessTable', 'scanToken')} THEN
      ${LIMIT_LOCK_WAIT}
      ALTER TABLE "BusinessTable" ADD COLUMN "scanToken" VARCHAR(64);
    END IF;
    IF to_regclass(quote_ident(current_schema()) || '."BusinessTable_scanToken_key"') IS NULL THEN
      ${LIMIT_LOCK_WAIT}
      CREATE UNIQUE INDEX "BusinessTable_scanToken_key" ON "BusinessTable"("scanToken");
    END IF;
  END $$;`,
    `DO $$ BEGIN
    IF ${columnMissing('BusinessProfile', 'selfServiceDineIn')} THEN
      ${LIMIT_LOCK_WAIT}
      ALTER TABLE "BusinessProfile" ADD COLUMN "selfServiceDineIn" BOOLEAN NOT NULL DEFAULT false;
    END IF;
    IF ${columnMissing('BusinessProfile', 'acceptsReservations')} THEN
      ${LIMIT_LOCK_WAIT}
      ALTER TABLE "BusinessProfile" ADD COLUMN "acceptsReservations" BOOLEAN NOT NULL DEFAULT false;
    END IF;
  END $$;`,
    `DO $$ BEGIN
    IF ${columnMissing('DineInTab', 'openedVia')} THEN
      ${LIMIT_LOCK_WAIT}
      ALTER TABLE "DineInTab" ADD COLUMN "openedVia" VARCHAR(20);
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint c
        JOIN pg_catalog.pg_class t ON t.oid = c.conrelid
        JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
        WHERE n.nspname = current_schema() AND t.relname = 'DineInTab' AND c.conname = 'ck_dineintab_opened_via') THEN
      ${LIMIT_LOCK_WAIT}
      ALTER TABLE "DineInTab" ADD CONSTRAINT ck_dineintab_opened_via CHECK (
        "openedVia" IS NULL
        OR ("openedVia" = 'TABLE_QR' AND "customerId" IS NOT NULL AND "tableId" IS NOT NULL)
      );
    END IF;
  END $$;`,
]);

module.exports = { TABLE_SCAN_DDL };
