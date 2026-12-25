-- A phone's push address belongs to one signed-in session. Additive only.
--   * User.fcmSession: the handle of that session (services/sessionHandle.js).
--     NULL is an address saved before this column.
--   * The index finds everybody who holds one address.
SET lock_timeout = '5s';

BEGIN;

ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "fcmSession" VARCHAR(32);
CREATE INDEX IF NOT EXISTS "User_fcmToken_idx" ON "User"("fcmToken");

COMMIT;
