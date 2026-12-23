-- Table bookings (2026-12-08). See the TableBooking note in prisma/schema.prisma.
--
-- Production applies the same DDL through infra/install-business-os-overlay.js
-- (infra/lib/tableBookingDdl.js; release chain and boot), guarded so a re-run
-- changes nothing.

CREATE TABLE "TableBooking" (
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
);

CREATE UNIQUE INDEX "TableBooking_bookingRef_key" ON "TableBooking"("bookingRef");
CREATE UNIQUE INDEX "TableBooking_dineInTabId_key" ON "TableBooking"("dineInTabId");
CREATE INDEX "TableBooking_businessProfileId_startsAt_idx" ON "TableBooking"("businessProfileId", "startsAt");
CREATE INDEX "TableBooking_tableId_startsAt_idx" ON "TableBooking"("tableId", "startsAt");
CREATE INDEX "TableBooking_customerId_startsAt_idx" ON "TableBooking"("customerId", "startsAt");

ALTER TABLE "TableBooking" ADD CONSTRAINT "TableBooking_shape_check" CHECK (
    "partySize" BETWEEN 1 AND 99
    AND "status" IN ('BOOKED', 'SEATED', 'CANCELLED', 'NO_SHOW')
    AND "endsAt" > "startsAt"
    AND ("cancelledBy" IS NULL OR "cancelledBy" IN ('GUEST', 'STAFF'))
);

ALTER TABLE "RestaurantWaitlistEntry" ADD COLUMN "customerId" INTEGER;
