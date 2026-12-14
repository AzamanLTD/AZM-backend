-- Brand colours (14 Dec 2026). Same DDL as infra/lib/brandColoursDdl.js
-- (applied by infra/install-business-os-overlay.js in the release chain).
--
-- ADDITIVE ONLY: two nullable columns, no default, no rewrite, no row changes.
-- Apply this BEFORE the code that reads the columns is deployed. Safe to run
-- twice. Each statement waits at most 5 seconds for its lock and then fails
-- (run it again later) instead of queueing behind a long transaction.

SET lock_timeout = '5s';

-- AlterTable
ALTER TABLE "BusinessProfile" ADD COLUMN IF NOT EXISTS "brandAccentColor" VARCHAR(7);
ALTER TABLE "BusinessProfile" ADD COLUMN IF NOT EXISTS "brandNeutralColor" VARCHAR(7);
