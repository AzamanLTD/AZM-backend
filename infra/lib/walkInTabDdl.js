// infra/lib/walkInTabDdl.js
// =============================================================================
// Walk-in dine-in tabs and kitchen tickets tied to their tab (2026-12-01).
//
// A walk-in is a guest without the Azaman app. Their tab belongs to NO account
// (DineInTab.customerId NULL) and carries what staff call them (guestLabel: a
// name or the table label). KitchenOrder.dineInTabId and
// KitchenOrderItem.dineInTabItemId tie a kitchen ticket, line by line, to the
// tab it was sent from.
//
// Applied by infra/install-business-os-overlay.js, which runs in the release
// chain AND at every boot (src/boot/businessOS.js). An ALTER TABLE takes an
// ACCESS EXCLUSIVE lock even when IF NOT EXISTS turns it into a no-op, and a
// CREATE INDEX IF NOT EXISTS still locks the table. So every step reads the
// catalogue first and changes only what is missing: on a converged database
// these statements take no lock on any of the four tables.
//
// Order matters: the label CHECK exists before customerId may be NULL, so no
// unlabelled walk-in tab can be written in between. Every existing row has a
// customer, so the CHECK holds for all of them. A label must contain a
// non-whitespace character (tabs and newlines count as blank; the POSIX class
// needs no backslash, so it does not depend on standard_conforming_strings). It is
// COALESCE-guarded because a CHECK that evaluates to NULL passes.
//
// When a step does alter a table (the first run on the live database) it
// waits at most LOCK_TIMEOUT for its lock and then fails the installer, which
// fails the release, instead of queueing every request to that table behind a
// long-running transaction.
//
// Names match what `prisma db push` gives the same schema (CI runs db push
// before the installers), so the two paths converge on one shape.
//
// Exported on its own so the real-PostgreSQL suite can run exactly these
// statements against the pre-change shape (__tests__/walk-in-tab-ddl.pg.test.js).
// =============================================================================
'use strict';

const LOCK_TIMEOUT = '10s';
// Inside a DO block: applies to that block's own transaction only.
const LIMIT_LOCK_WAIT = `PERFORM set_config('lock_timeout', '${LOCK_TIMEOUT}', true);`;

const WALK_IN_TAB_DDL = Object.freeze([
    `DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = 'DineInTab' AND column_name = 'guestLabel') THEN
      ${LIMIT_LOCK_WAIT}
      ALTER TABLE "DineInTab" ADD COLUMN "guestLabel" VARCHAR(100);
    END IF;
  END $$;`,
    `DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint c
        JOIN pg_catalog.pg_class t ON t.oid = c.conrelid
        JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
        WHERE n.nspname = current_schema() AND t.relname = 'DineInTab' AND c.conname = 'ck_dineintab_walk_in_has_label') THEN
      ${LIMIT_LOCK_WAIT}
      ALTER TABLE "DineInTab" ADD CONSTRAINT ck_dineintab_walk_in_has_label CHECK (
        "customerId" IS NOT NULL OR COALESCE("guestLabel" ~ '[^[:space:]]', false)
      );
    END IF;
  END $$;`,
    `DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = 'DineInTab' AND column_name = 'customerId'
          AND is_nullable = 'NO') THEN
      ${LIMIT_LOCK_WAIT}
      ALTER TABLE "DineInTab" ALTER COLUMN "customerId" DROP NOT NULL;
    END IF;
  END $$;`,
    `DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = 'KitchenOrder' AND column_name = 'dineInTabId') THEN
      ${LIMIT_LOCK_WAIT}
      ALTER TABLE "KitchenOrder" ADD COLUMN "dineInTabId" TEXT;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM information_schema.table_constraints
        WHERE table_schema = current_schema() AND constraint_name = 'KitchenOrder_dineInTabId_fkey') THEN
      ${LIMIT_LOCK_WAIT}
      ALTER TABLE "KitchenOrder" ADD CONSTRAINT "KitchenOrder_dineInTabId_fkey" FOREIGN KEY ("dineInTabId")
        REFERENCES "DineInTab"("id") ON DELETE SET NULL ON UPDATE CASCADE;
    END IF;
    IF to_regclass(quote_ident(current_schema()) || '."KitchenOrder_dineInTabId_idx"') IS NULL THEN
      ${LIMIT_LOCK_WAIT}
      CREATE INDEX "KitchenOrder_dineInTabId_idx" ON "KitchenOrder"("dineInTabId");
    END IF;
  END $$;`,
    `DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = 'KitchenOrderItem' AND column_name = 'dineInTabItemId') THEN
      ${LIMIT_LOCK_WAIT}
      ALTER TABLE "KitchenOrderItem" ADD COLUMN "dineInTabItemId" TEXT;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM information_schema.table_constraints
        WHERE table_schema = current_schema() AND constraint_name = 'KitchenOrderItem_dineInTabItemId_fkey') THEN
      ${LIMIT_LOCK_WAIT}
      ALTER TABLE "KitchenOrderItem" ADD CONSTRAINT "KitchenOrderItem_dineInTabItemId_fkey" FOREIGN KEY ("dineInTabItemId")
        REFERENCES "DineInTabItem"("id") ON DELETE SET NULL ON UPDATE CASCADE;
    END IF;
    IF to_regclass(quote_ident(current_schema()) || '."KitchenOrderItem_dineInTabItemId_idx"') IS NULL THEN
      ${LIMIT_LOCK_WAIT}
      CREATE INDEX "KitchenOrderItem_dineInTabItemId_idx" ON "KitchenOrderItem"("dineInTabItemId");
    END IF;
  END $$;`,
]);

module.exports = { WALK_IN_TAB_DDL, LOCK_TIMEOUT };
