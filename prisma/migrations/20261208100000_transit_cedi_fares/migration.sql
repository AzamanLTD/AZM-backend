-- Ride: cedi fares. Coach fares are set, stored and charged in cedis.
--
-- TransitTrip."fareGhs": the trip's authoritative fare in cedis; NULL on a
-- trip priced only in USDC (every trip made before this change).
-- TransitRouteTemplate."typicalFareGhs": the route's cedi fare, copied onto
-- the trips generated from it.
-- TransitBooking."currency"/"amountGhs"/"feeGhs": a seat booked at a cedi
-- fare records currency 'GHS' and the cedis charged; existing bookings keep
-- NULL (USDC).
--
-- Production applies the same DDL through infra/install-business-os-overlay.js
-- (infra/lib/transitCediDdl.js; release chain and boot), guarded so a re-run
-- changes nothing.

ALTER TABLE "TransitTrip" ADD COLUMN "fareGhs" DECIMAL(20,2);

ALTER TABLE "TransitRouteTemplate" ADD COLUMN "typicalFareGhs" DECIMAL(20,2);

ALTER TABLE "TransitBooking" ADD COLUMN "currency" VARCHAR(8);
ALTER TABLE "TransitBooking" ADD COLUMN "amountGhs" DECIMAL(20,2);
ALTER TABLE "TransitBooking" ADD COLUMN "feeGhs" DECIMAL(20,2);
ALTER TABLE "TransitBooking" ADD COLUMN "penaltyAmountGhs" DECIMAL(20,2);

ALTER TABLE "TransitBooking" ADD CONSTRAINT ck_transitbooking_cedi_amount CHECK (
  ("currency" IS NULL OR "currency" IN ('USDC', 'GHS'))
  AND ("currency" IS DISTINCT FROM 'GHS' OR ("amountGhs" IS NOT NULL AND "amountGhs" >= 0))
  AND ("feeGhs" IS NULL OR "feeGhs" >= 0)
);

-- TransitSeatHold: a seat held for a passenger while they pay; unique per
-- trip + seat; counted only until expiresAt.
CREATE TABLE "TransitSeatHold" (
    "id" TEXT NOT NULL,
    "tripId" TEXT NOT NULL,
    "seatId" VARCHAR(16) NOT NULL,
    "customerId" INTEGER NOT NULL,
    "holdGroup" VARCHAR(36) NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "TransitSeatHold_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "TransitSeatHold_tripId_seatId_key" ON "TransitSeatHold"("tripId", "seatId");
CREATE INDEX "TransitSeatHold_holdGroup_idx" ON "TransitSeatHold"("holdGroup");
CREATE INDEX "TransitSeatHold_customerId_idx" ON "TransitSeatHold"("customerId");
CREATE INDEX "TransitSeatHold_expiresAt_idx" ON "TransitSeatHold"("expiresAt");
ALTER TABLE "TransitSeatHold" ADD CONSTRAINT "TransitSeatHold_tripId_fkey" FOREIGN KEY ("tripId") REFERENCES "TransitTrip"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- TransitSeatHoldTally: how many fresh holds a passenger has started on a
-- trip (capped per passenger per trip; a booking clears it).
CREATE TABLE "TransitSeatHoldTally" (
    "tripId" TEXT NOT NULL,
    "customerId" INTEGER NOT NULL,
    "holds" INTEGER NOT NULL DEFAULT 0,
    "firstHeldAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastHeldAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "TransitSeatHoldTally_pkey" PRIMARY KEY ("tripId","customerId")
);
ALTER TABLE "TransitSeatHoldTally" ADD CONSTRAINT "TransitSeatHoldTally_tripId_fkey" FOREIGN KEY ("tripId") REFERENCES "TransitTrip"("id") ON DELETE CASCADE ON UPDATE CASCADE;
