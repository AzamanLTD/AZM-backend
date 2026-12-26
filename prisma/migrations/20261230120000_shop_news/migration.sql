-- A follower may stop a shop's news and still follow it.
-- Additive only: one new column.
SET lock_timeout = '5s';

BEGIN;

ALTER TABLE "BusinessFollower" ADD COLUMN "newsOff" BOOLEAN NOT NULL DEFAULT false;

COMMIT;
