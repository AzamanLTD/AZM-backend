-- Hotel stays in cedis (2026-12-08). Same DDL as infra/lib/stayCediDdl.js
-- (applied by infra/install-business-os-overlay.js in the release chain and
-- at boot).

-- AlterTable
ALTER TABLE "HotelRoom" ADD COLUMN "basePriceGhs" DECIMAL(20,2),
ADD COLUMN "weekendPriceGhs" DECIMAL(20,2);
ALTER TABLE "HotelRoom" ADD CONSTRAINT "ck_hotelroom_ghs_rates" CHECK (
    ("basePriceGhs" IS NULL OR "basePriceGhs" > 0)
    AND ("weekendPriceGhs" IS NULL OR "weekendPriceGhs" > 0));

-- AlterTable
ALTER TABLE "HotelRateOverride" ADD COLUMN "priceGhs" DECIMAL(20,2),
ALTER COLUMN "priceUsdc" DROP NOT NULL;
ALTER TABLE "HotelRateOverride" ADD CONSTRAINT "ck_hotelrateoverride_price" CHECK (
    ("priceGhs" IS NULL OR "priceGhs" > 0)
    AND ("priceGhs" IS NOT NULL OR "priceUsdc" IS NOT NULL));

-- AlterTable
ALTER TABLE "Reservation" ADD COLUMN "currency" VARCHAR(8),
ADD COLUMN "amountGhs" DECIMAL(20,2),
ADD COLUMN "penaltyAmountGhs" DECIMAL(20,2),
ADD COLUMN "depositGhs" DECIMAL(20,2);
ALTER TABLE "Reservation" ADD CONSTRAINT "ck_reservation_currency" CHECK (
    ("currency" IS NULL AND "amountGhs" IS NULL)
    OR (COALESCE("currency", '') = 'GHS' AND "amountGhs" IS NOT NULL AND COALESCE("amountGhs", 0) > 0));
ALTER TABLE "Reservation" ADD CONSTRAINT "ck_reservation_deposit_ghs" CHECK ("depositGhs" IS NULL OR "depositGhs" > 0);
