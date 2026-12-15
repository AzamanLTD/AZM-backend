-- Account deletion (15 Dec 2026): the store-required in-app deletion.
--
-- ADDITIVE ONLY: two new tables and their indexes. Nothing existing is altered,
-- renamed, dropped or backfilled, and no foreign key is added, so "User" is not
-- locked. Safe to run twice (every statement checks first). The same DDL is in
-- infra/lib/accountDeletionDdl.js, run by infra/install-account-deletion-overlay.js.
-- The owner applies this BEFORE deploying the code that reads the tables.
--
-- No rows are inserted: the setting row (id 1) is created the first time an admin
-- saves it. Until then the code defaults apply: deletion OFF, dry run ON, 30 days.

SET lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS "AccountDeletionRequest" (
    "id" TEXT NOT NULL,
    "userId" INTEGER NOT NULL,
    "activeKey" VARCHAR(20),
    "erasureRef" VARCHAR(40) NOT NULL,
    "status" VARCHAR(16) NOT NULL DEFAULT 'PENDING',
    "reasonCode" VARCHAR(30),
    "requestedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "scheduledFor" TIMESTAMP(3) NOT NULL,
    "nextAttemptAt" TIMESTAMP(3),
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "lastError" VARCHAR(300),
    "lastBlockers" JSONB,
    "lastCheckedAt" TIMESTAMP(3),
    "dryRunReport" JSONB,
    "processingStartedAt" TIMESTAMP(3),
    "cancelledAt" TIMESTAMP(3),
    "completedAt" TIMESTAMP(3),
    "summary" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AccountDeletionRequest_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "AccountDeletionSetting" (
    "id" INTEGER NOT NULL DEFAULT 1,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "dryRun" BOOLEAN NOT NULL DEFAULT true,
    "graceDays" INTEGER NOT NULL DEFAULT 30,
    "updatedById" INTEGER,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AccountDeletionSetting_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "AccountDeletionRequest_activeKey_key" ON "AccountDeletionRequest"("activeKey");

CREATE UNIQUE INDEX IF NOT EXISTS "AccountDeletionRequest_erasureRef_key" ON "AccountDeletionRequest"("erasureRef");

CREATE INDEX IF NOT EXISTS "AccountDeletionRequest_userId_requestedAt_idx" ON "AccountDeletionRequest"("userId", "requestedAt");

CREATE INDEX IF NOT EXISTS "AccountDeletionRequest_status_scheduledFor_idx" ON "AccountDeletionRequest"("status", "scheduledFor");
