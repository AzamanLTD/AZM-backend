// infra/lib/stayFolioDdl.js
// =============================================================================
// The room bill (2026-12-08).
//
// A checked-in stay runs one bill: a cedi dine-in tab tied to the stay. The
// hotel's restaurant, its till and room service add to it, the guest sees it
// live, and it is settled at checkout (in the app through the shared bill, or
// in cash at the desk). This adds:
//
//   • DineInTab."reservationId" TEXT, nullable, UNIQUE, FK to Reservation
//     (ON DELETE SET NULL): the stay a tab is the room bill of. NULL for
//     every restaurant tab.
//   • GlobalSettings."stayFolioEnabled" BOOLEAN NOT NULL DEFAULT false: the
//     admin switch. Off, no room bill is opened and nothing is posted to a
//     room. A bill opened while it was on still has to be settled before
//     checkout: turning the switch off never writes off what a guest owes.
//
// Applied by infra/install-business-os-overlay.js, which runs in the release
// chain AND at every boot. Each step reads the catalogue first, so on a
// converged database nothing here takes a lock; a step that does alter a
// table waits at most LOCK_TIMEOUT. Names match what `prisma db push` gives
// the same schema. Same DDL as prisma/migrations/20261208120000_stay_room_bill.
// =============================================================================
'use strict';

const { LOCK_TIMEOUT } = require('./walkInTabDdl');

const LIMIT_LOCK_WAIT = `PERFORM set_config('lock_timeout', '${LOCK_TIMEOUT}', true);`;

const columnMissing = (table, column) => `NOT EXISTS (SELECT 1 FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = '${table}' AND column_name = '${column}')`;

const constraintMissing = (table, name) => `NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint c
        JOIN pg_catalog.pg_class t ON t.oid = c.conrelid
        JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
        WHERE n.nspname = current_schema() AND t.relname = '${table}' AND c.conname = '${name}')`;

const indexMissing = (name) => `to_regclass(quote_ident(current_schema()) || '."${name}"') IS NULL`;

const STAY_FOLIO_DDL = Object.freeze([
    `DO $$ BEGIN
    IF ${columnMissing('GlobalSettings', 'stayFolioEnabled')} THEN
      ${LIMIT_LOCK_WAIT}
      ALTER TABLE "GlobalSettings" ADD COLUMN "stayFolioEnabled" BOOLEAN NOT NULL DEFAULT false;
    END IF;
  END $$;`,

    `DO $$ BEGIN
    IF ${columnMissing('DineInTab', 'reservationId')} THEN
      ${LIMIT_LOCK_WAIT}
      ALTER TABLE "DineInTab" ADD COLUMN "reservationId" TEXT;
    END IF;
  END $$;`,

    `DO $$ BEGIN
    IF ${indexMissing('DineInTab_reservationId_key')} THEN
      ${LIMIT_LOCK_WAIT}
      CREATE UNIQUE INDEX "DineInTab_reservationId_key" ON "DineInTab"("reservationId");
    END IF;
  END $$;`,

    `DO $$ BEGIN
    IF ${constraintMissing('DineInTab', 'DineInTab_reservationId_fkey')} THEN
      ${LIMIT_LOCK_WAIT}
      ALTER TABLE "DineInTab" ADD CONSTRAINT "DineInTab_reservationId_fkey"
        FOREIGN KEY ("reservationId") REFERENCES "Reservation"("id") ON DELETE SET NULL ON UPDATE CASCADE;
    END IF;
  END $$;`,
]);

module.exports = { STAY_FOLIO_DDL };
