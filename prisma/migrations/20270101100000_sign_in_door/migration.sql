-- Which door a sign-in came through: 'ADMIN' or 'BUSINESS' for the portals'
-- own sign-ins, empty for the app. Additive only: one empty column.
SET lock_timeout = '5s';

BEGIN;

ALTER TABLE "RefreshToken" ADD COLUMN "door" TEXT;

COMMIT;
