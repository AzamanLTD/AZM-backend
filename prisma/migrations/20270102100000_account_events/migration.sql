-- What was done with an account, and which doors refused somebody. Kept for 30
-- days (services/activity/record.js). Additive only: one new table.
SET lock_timeout = '5s';

BEGIN;

CREATE TABLE "AccountEvent" (
  "id" BIGSERIAL NOT NULL,
  "userId" INTEGER,
  "kind" VARCHAR(12) NOT NULL,
  "door" VARCHAR(160) NOT NULL,
  "status" INTEGER NOT NULL,
  "code" VARCHAR(60),
  "address" VARCHAR(64),
  "device" VARCHAR(200),
  "times" INTEGER NOT NULL DEFAULT 1,
  "firstAt" TIMESTAMP(3) NOT NULL,
  "at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "AccountEvent_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "AccountEvent_userId_id_idx" ON "AccountEvent"("userId", "id" DESC);
CREATE INDEX "AccountEvent_kind_at_idx" ON "AccountEvent"("kind", "at" DESC);
CREATE INDEX "AccountEvent_at_idx" ON "AccountEvent"("at");

COMMIT;
