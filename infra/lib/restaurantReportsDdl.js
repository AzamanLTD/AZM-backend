// infra/lib/restaurantReportsDdl.js
// =============================================================================
// Restaurant reports (2026-12-08): how many people sit at a dine-in table.
//
//   • "DineInTab"."partySize" INTEGER (nullable): the covers the waiter or
//     counter entered; NULL when nobody said (reports then count the Azaman
//     guests on the bill).
//
// Applied by infra/install-business-os-overlay.js (release chain and boot),
// after waiterFloorDdl.js. The catalogue is read first, so a converged
// database takes no lock; the ALTER waits at most LOCK_TIMEOUT. Nullable, so
// adding it rewrites nothing. Names match `prisma db push`.
//
// Same DDL as prisma/migrations/20261208130000_dine_in_party_size.
// =============================================================================
'use strict';

const { LOCK_TIMEOUT } = require('./walkInTabDdl');

const RESTAURANT_REPORTS_DDL = Object.freeze([
    `DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = 'DineInTab' AND column_name = 'partySize') THEN
      PERFORM set_config('lock_timeout', '${LOCK_TIMEOUT}', true);
      ALTER TABLE "DineInTab" ADD COLUMN "partySize" INTEGER;
    END IF;
  END $$;`,
]);

module.exports = { RESTAURANT_REPORTS_DDL };
