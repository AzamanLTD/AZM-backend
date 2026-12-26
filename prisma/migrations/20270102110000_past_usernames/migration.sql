-- The usernames people had before, so nobody else can take one straight away
-- (services/onboarding/pastUsernames.js). Additive only: one new table.
SET lock_timeout = '5s';

BEGIN;

CREATE TABLE "PastUsername" (
  "nameKey" VARCHAR(255) NOT NULL,
  "userId" INTEGER NOT NULL,
  "name" VARCHAR(255) NOT NULL,
  "leftAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "PastUsername_pkey" PRIMARY KEY ("nameKey")
);
CREATE INDEX "PastUsername_userId_leftAt_idx" ON "PastUsername"("userId", "leftAt" DESC);

COMMIT;
