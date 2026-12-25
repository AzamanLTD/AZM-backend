-- Running a hotel from the phone. Additive only.
--   * A walk-in guest without an Azaman account is kept by name, and by phone
--     when they give one. Every stay has an account or a name.
--   * A hotel chooses the nights that count as its weekend. Hotels that exist
--     today keep Saturday and Sunday nights (empty means they never chose);
--     new ones start with Friday and Saturday nights.
--   * A room can be retired and brought back.
SET lock_timeout = '5s';

BEGIN;

ALTER TABLE "Reservation" ALTER COLUMN "customerId" DROP NOT NULL;
ALTER TABLE "Reservation" ADD COLUMN "guestName" VARCHAR(100);
ALTER TABLE "Reservation" ADD COLUMN "guestPhone" VARCHAR(20);
ALTER TABLE "Reservation" ADD CONSTRAINT "Reservation_guest_known"
    CHECK ("customerId" IS NOT NULL OR length(btrim(coalesce("guestName", ''))) > 0) NOT VALID;

ALTER TABLE "BusinessProfile" ADD COLUMN "weekendNights" INTEGER[];
ALTER TABLE "BusinessProfile" ALTER COLUMN "weekendNights" SET DEFAULT ARRAY[5, 6]::INTEGER[];

ALTER TABLE "HotelRoom" ADD COLUMN "retiredAt" TIMESTAMP(3);

COMMIT;
