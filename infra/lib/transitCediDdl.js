// infra/lib/transitCediDdl.js
// =============================================================================
// Ride: cedi fares (2026-12-08).
//
// Coach fares are set, stored and charged in cedis. This adds:
//
//   • TransitTrip."fareGhs" DECIMAL(20,2), nullable: the trip's authoritative
//     fare in cedis. NULL on a trip priced only in USDC (every trip made
//     before this change), whose fareUsdc stays its fare.
//   • TransitRouteTemplate."typicalFareGhs" DECIMAL(20,2), nullable: the
//     route's cedi fare, copied onto the trips generated from it.
//   • TransitBooking."currency" VARCHAR(8), "amountGhs" and "feeGhs"
//     DECIMAL(20,2), all nullable, plus "penaltyAmountGhs" (the cedi
//     no-show penalty): a seat booked at a cedi fare records
//     currency 'GHS' and the cedis charged; every existing booking keeps
//     NULL (USDC). A CHECK keeps a 'GHS' booking's cedi amount present and
//     not negative.
//   • TransitSeatHold: a seat held for a passenger while they pay, unique per
//     trip + seat, counted only until it expires.
//   • TransitSeatHoldTally: how many fresh holds a passenger has started on a
//     trip (capped), keyed by trip + passenger.
//
// Applied by infra/install-business-os-overlay.js, which runs in the release
// chain AND at every boot (src/boot/businessOS.js). As in tableScanDdl.js,
// every step reads the catalogue first and changes only what is missing, so
// on a converged database these statements take no lock on any table; a step
// that does alter a table waits at most LOCK_TIMEOUT for its lock. Each column
// is nullable with no default, which PostgreSQL adds without rewriting the
// table. Names match what `prisma db push` gives the same schema.
//
// Same DDL as prisma/migrations/20261208100000_transit_cedi_fares.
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

const TRANSIT_CEDI_DDL = Object.freeze([
    `DO $$ BEGIN
    IF ${columnMissing('TransitTrip', 'fareGhs')} THEN
      ${LIMIT_LOCK_WAIT}
      ALTER TABLE "TransitTrip" ADD COLUMN "fareGhs" DECIMAL(20,2);
    END IF;
  END $$;`,
    `DO $$ BEGIN
    IF ${columnMissing('TransitRouteTemplate', 'typicalFareGhs')} THEN
      ${LIMIT_LOCK_WAIT}
      ALTER TABLE "TransitRouteTemplate" ADD COLUMN "typicalFareGhs" DECIMAL(20,2);
    END IF;
  END $$;`,
    `DO $$ BEGIN
    IF ${columnMissing('TransitBooking', 'currency')} THEN
      ${LIMIT_LOCK_WAIT}
      ALTER TABLE "TransitBooking" ADD COLUMN "currency" VARCHAR(8);
    END IF;
    IF ${columnMissing('TransitBooking', 'amountGhs')} THEN
      ${LIMIT_LOCK_WAIT}
      ALTER TABLE "TransitBooking" ADD COLUMN "amountGhs" DECIMAL(20,2);
    END IF;
    IF ${columnMissing('TransitBooking', 'feeGhs')} THEN
      ${LIMIT_LOCK_WAIT}
      ALTER TABLE "TransitBooking" ADD COLUMN "feeGhs" DECIMAL(20,2);
    END IF;
    IF ${columnMissing('TransitBooking', 'penaltyAmountGhs')} THEN
      ${LIMIT_LOCK_WAIT}
      ALTER TABLE "TransitBooking" ADD COLUMN "penaltyAmountGhs" DECIMAL(20,2);
    END IF;
    IF ${constraintMissing('TransitBooking', 'ck_transitbooking_cedi_amount')} THEN
      ${LIMIT_LOCK_WAIT}
      ALTER TABLE "TransitBooking" ADD CONSTRAINT ck_transitbooking_cedi_amount CHECK (
        ("currency" IS NULL OR "currency" IN ('USDC', 'GHS'))
        AND ("currency" IS DISTINCT FROM 'GHS' OR ("amountGhs" IS NOT NULL AND "amountGhs" >= 0))
        AND ("feeGhs" IS NULL OR "feeGhs" >= 0)
      );
    END IF;
  END $$;`,
    // Seat holds while a passenger pays (TransitSeatHold). CREATE TABLE IF
    // NOT EXISTS takes no lock on a converged database.
    `CREATE TABLE IF NOT EXISTS "TransitSeatHold" (
    "id" TEXT NOT NULL,
    "tripId" TEXT NOT NULL,
    "seatId" VARCHAR(16) NOT NULL,
    "customerId" INTEGER NOT NULL,
    "holdGroup" VARCHAR(36) NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "TransitSeatHold_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "TransitSeatHold_tripId_fkey" FOREIGN KEY ("tripId") REFERENCES "TransitTrip"("id") ON DELETE CASCADE ON UPDATE CASCADE
  );`,
    'CREATE UNIQUE INDEX IF NOT EXISTS "TransitSeatHold_tripId_seatId_key" ON "TransitSeatHold"("tripId", "seatId");',
    'CREATE INDEX IF NOT EXISTS "TransitSeatHold_holdGroup_idx" ON "TransitSeatHold"("holdGroup");',
    'CREATE INDEX IF NOT EXISTS "TransitSeatHold_customerId_idx" ON "TransitSeatHold"("customerId");',
    'CREATE INDEX IF NOT EXISTS "TransitSeatHold_expiresAt_idx" ON "TransitSeatHold"("expiresAt");',
    `CREATE TABLE IF NOT EXISTS "TransitSeatHoldTally" (
    "tripId" TEXT NOT NULL,
    "customerId" INTEGER NOT NULL,
    "holds" INTEGER NOT NULL DEFAULT 0,
    "firstHeldAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastHeldAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "TransitSeatHoldTally_pkey" PRIMARY KEY ("tripId","customerId"),
    CONSTRAINT "TransitSeatHoldTally_tripId_fkey" FOREIGN KEY ("tripId") REFERENCES "TransitTrip"("id") ON DELETE CASCADE ON UPDATE CASCADE
  );`,
]);

module.exports = { TRANSIT_CEDI_DDL };
