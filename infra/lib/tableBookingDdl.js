// infra/lib/tableBookingDdl.js
// =============================================================================
// Table bookings (2026-12-08). See the TableBooking note in prisma/schema.prisma.
//
//   • table "TableBooking" (plain columns, no foreign keys) with its indexes;
//   • CHECKs: a party of 1 to 99, a known status, a booking that ends after
//     it starts;
//   • "RestaurantWaitlistEntry"."customerId" INTEGER (nullable): who joined
//     the waitlist from the app.
//
// Applied by infra/install-business-os-overlay.js (release chain and boot),
// after restaurantReportsDdl.js. Every step reads the catalogue first, so a
// converged database takes no lock; an ALTER waits at most LOCK_TIMEOUT.
// Names match `prisma db push`.
//
// Same DDL as prisma/migrations/20261208140000_table_bookings.
// =============================================================================
'use strict';

const { LOCK_TIMEOUT } = require('./walkInTabDdl');

const LIMIT_LOCK_WAIT = `PERFORM set_config('lock_timeout', '${LOCK_TIMEOUT}', true);`;

const TABLE_BOOKING_DDL = Object.freeze([
    `CREATE TABLE IF NOT EXISTS "TableBooking" (
    "id" TEXT NOT NULL,
    "bookingRef" VARCHAR(16) NOT NULL,
    "businessProfileId" TEXT NOT NULL,
    "locationId" TEXT,
    "tableId" TEXT,
    "customerId" INTEGER,
    "guestName" VARCHAR(100),
    "phone" VARCHAR(20),
    "partySize" INTEGER NOT NULL,
    "startsAt" TIMESTAMP(3) NOT NULL,
    "endsAt" TIMESTAMP(3) NOT NULL,
    "status" VARCHAR(16) NOT NULL DEFAULT 'BOOKED',
    "note" VARCHAR(300),
    "dineInTabId" TEXT,
    "createdById" INTEGER,
    "seatedAt" TIMESTAMP(3),
    "cancelledAt" TIMESTAMP(3),
    "cancelledBy" VARCHAR(16),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "TableBooking_pkey" PRIMARY KEY ("id")
  );`,
    `CREATE UNIQUE INDEX IF NOT EXISTS "TableBooking_bookingRef_key" ON "TableBooking"("bookingRef");`,
    `CREATE UNIQUE INDEX IF NOT EXISTS "TableBooking_dineInTabId_key" ON "TableBooking"("dineInTabId");`,
    `CREATE INDEX IF NOT EXISTS "TableBooking_businessProfileId_startsAt_idx" ON "TableBooking"("businessProfileId", "startsAt");`,
    `CREATE INDEX IF NOT EXISTS "TableBooking_tableId_startsAt_idx" ON "TableBooking"("tableId", "startsAt");`,
    `CREATE INDEX IF NOT EXISTS "TableBooking_customerId_startsAt_idx" ON "TableBooking"("customerId", "startsAt");`,
    `DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'TableBooking_shape_check') THEN
      ALTER TABLE "TableBooking" ADD CONSTRAINT "TableBooking_shape_check" CHECK (
        "partySize" BETWEEN 1 AND 99
        AND "status" IN ('BOOKED', 'SEATED', 'CANCELLED', 'NO_SHOW')
        AND "endsAt" > "startsAt"
        AND ("cancelledBy" IS NULL OR "cancelledBy" IN ('GUEST', 'STAFF'))
      );
    END IF;
  END $$;`,
    `DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = 'RestaurantWaitlistEntry' AND column_name = 'customerId') THEN
      ${LIMIT_LOCK_WAIT}
      ALTER TABLE "RestaurantWaitlistEntry" ADD COLUMN "customerId" INTEGER;
    END IF;
  END $$;`,
]);

module.exports = { TABLE_BOOKING_DDL };
