-- Azaman's own testing businesses. One new column with a constant default: no
-- existing row is rewritten and every existing business reads as not testing.
-- Apply this before starting the server that uses it.
-- The column takes a short lock on "BusinessProfile"; if it is not free within
-- five seconds the migration stops and can be run again.
SET lock_timeout = '5s';

BEGIN;

ALTER TABLE "BusinessProfile" ADD COLUMN "isTesting" BOOLEAN NOT NULL DEFAULT false;

COMMIT;
