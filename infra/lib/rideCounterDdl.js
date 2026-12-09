// infra/lib/rideCounterDdl.js
// =============================================================================
// Ride: the station counter (2026-12-08).
//
//   • TransitBooking."customerId" becomes NULLABLE: a ticket sold at the
//     counter to someone without the app has no account (the buyer's name and
//     phone are kept in the booking's metadata).
//   • TransitSeatHold."soldById" INTEGER NULL: the counter agent who held
//     seats in a passenger's name for the passenger to pay from their wallet.
//   • TransitSeatHoldTally."counterHolds" INTEGER NOT NULL DEFAULT 0: how
//     many times counter agents held seats in this passenger's name on this
//     trip (capped, apart from the passenger's own holds).
//   • GlobalSettings."rideCounterSmsEnabled" BOOLEAN NOT NULL DEFAULT false:
//     counter tickets may be sent by SMS (admin-settable).
//
// Applied by infra/install-business-os-overlay.js, which runs in the release
// chain AND at every boot. Each step reads the catalogue first, so on a
// converged database nothing here takes a lock; a step that does alter the
// table waits at most LOCK_TIMEOUT. Dropping NOT NULL and adding a nullable
// column or a constant default never rewrite the table. Names match what
// `prisma db push` gives the same schema. Same DDL as
// prisma/migrations/20261208230000_ride_counter_sales.
// =============================================================================
'use strict';

const { LOCK_TIMEOUT } = require('./walkInTabDdl');

const LIMIT_LOCK_WAIT = `PERFORM set_config('lock_timeout', '${LOCK_TIMEOUT}', true);`;

const columnMissing = (table, column) => `NOT EXISTS (SELECT 1 FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = '${table}' AND column_name = '${column}')`;

const columnNotNull = (table, column) => `EXISTS (SELECT 1 FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = '${table}' AND column_name = '${column}'
          AND is_nullable = 'NO')`;

const RIDE_COUNTER_DDL = Object.freeze([
    `DO $$ BEGIN
    IF ${columnNotNull('TransitBooking', 'customerId')} THEN
      ${LIMIT_LOCK_WAIT}
      ALTER TABLE "TransitBooking" ALTER COLUMN "customerId" DROP NOT NULL;
    END IF;
  END $$;`,

    `DO $$ BEGIN
    IF ${columnMissing('TransitSeatHold', 'soldById')} THEN
      ${LIMIT_LOCK_WAIT}
      ALTER TABLE "TransitSeatHold" ADD COLUMN "soldById" INTEGER;
    END IF;
  END $$;`,

    `DO $$ BEGIN
    IF ${columnMissing('TransitSeatHoldTally', 'counterHolds')} THEN
      ${LIMIT_LOCK_WAIT}
      ALTER TABLE "TransitSeatHoldTally" ADD COLUMN "counterHolds" INTEGER NOT NULL DEFAULT 0;
    END IF;
  END $$;`,

    `DO $$ BEGIN
    IF ${columnMissing('GlobalSettings', 'rideCounterSmsEnabled')} THEN
      ${LIMIT_LOCK_WAIT}
      ALTER TABLE "GlobalSettings" ADD COLUMN "rideCounterSmsEnabled" BOOLEAN NOT NULL DEFAULT false;
    END IF;
  END $$;`,
]);

module.exports = { RIDE_COUNTER_DDL };
