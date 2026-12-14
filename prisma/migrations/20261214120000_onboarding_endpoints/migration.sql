-- Onboarding endpoints (14 Dec 2026). Same DDL as
-- infra/lib/onboardingEndpointsDdl.js (applied by
-- infra/install-business-os-overlay.js in the release chain).
--
-- ADDITIVE ONLY: five nullable columns on "User" (no default), one column with
-- a constant default on "GlobalSettings", and one new table. No row is changed
-- and no table is rewritten. Apply this BEFORE the code that reads the columns
-- is deployed. Safe to run twice. Each ALTER waits at most 5 seconds for its
-- lock and then fails (run it again later) instead of queueing behind a long
-- transaction.

SET lock_timeout = '5s';

-- AlterTable
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "howHeard" VARCHAR(24);
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "howHeardDetail" VARCHAR(80);
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "onboardingInterests" JSONB;
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "referredByUserId" INTEGER;
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "referralAppliedAt" TIMESTAMP(3);
ALTER TABLE "GlobalSettings" ADD COLUMN IF NOT EXISTS "referralApplyWindowDays" INTEGER NOT NULL DEFAULT 7;

-- CreateTable
CREATE TABLE IF NOT EXISTS "HandleHold" (
    "id" TEXT NOT NULL,
    "handle" VARCHAR(30) NOT NULL,
    "handleKey" VARCHAR(30) NOT NULL,
    "deviceId" VARCHAR(64) NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "HandleHold_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "HandleHold_handleKey_key" ON "HandleHold"("handleKey");
CREATE UNIQUE INDEX IF NOT EXISTS "HandleHold_deviceId_key" ON "HandleHold"("deviceId");
CREATE INDEX IF NOT EXISTS "HandleHold_expiresAt_idx" ON "HandleHold"("expiresAt");
