// infra/lib/accountDeletionDdl.js
// =============================================================================
// Account deletion (15 Dec 2026): two new tables. Additive only; each statement
// checks first, so running it again changes nothing. No existing table is
// touched, not even to add a foreign key, so nothing locks "User".
//
// Same DDL as prisma/migrations/20261215120000_account_deletion, rendered from
// the models at the end of prisma/schema.prisma. The test
// __tests__/accountDeletion.schema.test.js keeps the three in step.
// =============================================================================
'use strict';

const ACCOUNT_DELETION_TABLES = Object.freeze(['AccountDeletionRequest', 'AccountDeletionSetting']);

const ACCOUNT_DELETION_DDL = Object.freeze([
    `CREATE TABLE IF NOT EXISTS "AccountDeletionRequest" (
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
);`,
    `CREATE TABLE IF NOT EXISTS "AccountDeletionSetting" (
    "id" INTEGER NOT NULL DEFAULT 1,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "dryRun" BOOLEAN NOT NULL DEFAULT true,
    "graceDays" INTEGER NOT NULL DEFAULT 30,
    "updatedById" INTEGER,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AccountDeletionSetting_pkey" PRIMARY KEY ("id")
);`,
    `CREATE UNIQUE INDEX IF NOT EXISTS "AccountDeletionRequest_activeKey_key" ON "AccountDeletionRequest"("activeKey");`,
    `CREATE UNIQUE INDEX IF NOT EXISTS "AccountDeletionRequest_erasureRef_key" ON "AccountDeletionRequest"("erasureRef");`,
    `CREATE INDEX IF NOT EXISTS "AccountDeletionRequest_userId_requestedAt_idx" ON "AccountDeletionRequest"("userId", "requestedAt");`,
    `CREATE INDEX IF NOT EXISTS "AccountDeletionRequest_status_scheduledFor_idx" ON "AccountDeletionRequest"("status", "scheduledFor");`,
]);

module.exports = { ACCOUNT_DELETION_DDL, ACCOUNT_DELETION_TABLES };
