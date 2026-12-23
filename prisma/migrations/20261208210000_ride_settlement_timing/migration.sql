-- Ride: when an arrived trip pays out (2026-12-08). Same DDL as
-- infra/lib/rideSettlementDdl.js (applied by infra/install-business-os-overlay.js
-- in the release chain and at boot).

-- AlterTable
ALTER TABLE "GlobalSettings" ADD COLUMN "rideArrivalMinMinutes" INTEGER NOT NULL DEFAULT 10,
ADD COLUMN "rideSettleDelayMinutes" INTEGER NOT NULL DEFAULT 60;
