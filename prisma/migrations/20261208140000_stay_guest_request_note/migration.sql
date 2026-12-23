-- A hotel guest's own words for a request (2026-12-08), kept apart from the
-- task's description. Same DDL as infra/lib/stayRequestDdl.js (applied by
-- infra/install-business-os-overlay.js in the release chain and at boot).

-- AlterTable
ALTER TABLE "HotelHousekeepingTask" ADD COLUMN "guestNote" VARCHAR(300);
