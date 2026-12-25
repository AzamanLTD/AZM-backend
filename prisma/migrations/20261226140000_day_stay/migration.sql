-- Weekend price and day stays are each hotel's own choice. Additive only.
--   * weekendPriceOn: false keeps the weekend prices on the rooms and counts
--     them nowhere; NULL is a hotel that never said, and they count as before.
--   * A hotel may also sell rooms for the day, at a day price in cedis.
--   * Reservation.dayStay: the capacity authority adds this column first on a
--     release, because its trigger reads it.
SET lock_timeout = '5s';

BEGIN;

ALTER TABLE "BusinessProfile" ADD COLUMN IF NOT EXISTS "weekendPriceOn" BOOLEAN;
ALTER TABLE "BusinessProfile" ADD COLUMN IF NOT EXISTS "dayStayOn" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "BusinessProfile" ADD COLUMN IF NOT EXISTS "dayStayFrom" VARCHAR(5);
ALTER TABLE "BusinessProfile" ADD COLUMN IF NOT EXISTS "dayStayUntil" VARCHAR(5);

ALTER TABLE "Reservation" ADD COLUMN IF NOT EXISTS "dayStay" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "HotelRoom" ADD COLUMN IF NOT EXISTS "dayPriceGhs" DECIMAL(20,2) CHECK ("dayPriceGhs" > 0);

COMMIT;
