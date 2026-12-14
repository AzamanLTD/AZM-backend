-- Ride: parcel prices in cedis (2026-12-14). Same DDL as
-- infra/lib/cargoCediDdl.js (applied by infra/install-business-os-overlay.js
-- in the release chain and at boot). Apply BEFORE deploying the code that
-- writes priceGhs.
--
-- Existing parcels keep priceGhs NULL (shown as a dash). priceUsdc stops being
-- required so a parcel priced only in cedis does not store a false 0.

-- AlterTable
ALTER TABLE "CargoParcel" ADD COLUMN IF NOT EXISTS "priceGhs" DECIMAL(20,2);
ALTER TABLE "CargoParcel" ALTER COLUMN "priceUsdc" DROP NOT NULL;
