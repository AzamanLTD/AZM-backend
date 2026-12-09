-- Ride: the station counter (2026-12-08). Same DDL as
-- infra/lib/rideCounterDdl.js (applied by infra/install-business-os-overlay.js
-- in the release chain and at boot).

-- AlterTable
ALTER TABLE "GlobalSettings" ADD COLUMN     "rideCounterSmsEnabled" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "TransitBooking" ALTER COLUMN "customerId" DROP NOT NULL;

-- AlterTable
ALTER TABLE "TransitSeatHold" ADD COLUMN     "soldById" INTEGER;

-- AlterTable
ALTER TABLE "TransitSeatHoldTally" ADD COLUMN     "counterHolds" INTEGER NOT NULL DEFAULT 0;
