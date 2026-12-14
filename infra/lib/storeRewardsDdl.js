// infra/lib/storeRewardsDdl.js
// =============================================================================
// Store rewards, phase A (14 Dec 2026): eight new tables. Additive only; each
// statement checks first, so running it again changes nothing.
//
// Same DDL as prisma/migrations/20261214140000_store_rewards, rendered from
// the models at the end of prisma/schema.prisma (`prisma migrate diff`). The
// test __tests__/storeRewards.schema.test.js keeps the three in step.
// =============================================================================
'use strict';

const STORE_REWARDS_TABLES = Object.freeze([
    'StoreRewardLimits', 'StoreRewardProgram', 'StoreRewardRule', 'StoreReward',
    'StoreRewardGrant', 'StoreRewardEvent', 'StoreRewardDraw', 'StoreRewardPreference',
]);

const STORE_REWARDS_DDL = Object.freeze([
    `CREATE TABLE IF NOT EXISTS "StoreRewardLimits" (
    "id" INTEGER NOT NULL DEFAULT 1,
    "killSwitch" BOOLEAN NOT NULL DEFAULT false,
    "requireKybVerified" BOOLEAN NOT NULL DEFAULT true,
    "maxPercentOff" DECIMAL(5,2) NOT NULL DEFAULT 30,
    "maxRewardValueCedi" DECIMAL(12,2) NOT NULL DEFAULT 200,
    "minOrderCedi" DECIMAL(12,2) NOT NULL DEFAULT 1,
    "minThreshold" INTEGER NOT NULL DEFAULT 2,
    "maxThreshold" INTEGER NOT NULL DEFAULT 100,
    "maxGraceUnits" INTEGER NOT NULL DEFAULT 1,
    "minValidDays" INTEGER NOT NULL DEFAULT 1,
    "maxValidDays" INTEGER NOT NULL DEFAULT 14,
    "maxRewardsPerProgram" INTEGER NOT NULL DEFAULT 10,
    "maxRulesPerProgram" INTEGER NOT NULL DEFAULT 5,
    "maxGrantsPerCustomerPerWeek" INTEGER NOT NULL DEFAULT 2,
    "maxRedemptionsPerCustomerPerDay" INTEGER NOT NULL DEFAULT 2,
    "drawEntryCapPerCustomer" INTEGER NOT NULL DEFAULT 10,
    "drawCooloffDays" INTEGER NOT NULL DEFAULT 7,
    "drawMonthlyWinCap" INTEGER NOT NULL DEFAULT 2,
    "maxDrawWinnersPerWeek" INTEGER NOT NULL DEFAULT 3,
    "maxDrawWeeklyBudgetCedi" DECIMAL(12,2) NOT NULL DEFAULT 300,
    "codeTtlMinutes" INTEGER NOT NULL DEFAULT 10,
    "updatedById" INTEGER,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "StoreRewardLimits_pkey" PRIMARY KEY ("id")
)`,
    `CREATE TABLE IF NOT EXISTS "StoreRewardProgram" (
    "id" TEXT NOT NULL,
    "businessProfileId" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "timezone" VARCHAR(60) NOT NULL DEFAULT 'Africa/Accra',
    "startsAt" TIMESTAMP(3),
    "endsAt" TIMESTAMP(3),
    "termsText" VARCHAR(1000),
    "version" INTEGER NOT NULL DEFAULT 1,
    "drawEnabled" BOOLEAN NOT NULL DEFAULT false,
    "drawWeeklyBudgetCedi" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "drawWinnersPerWeek" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "StoreRewardProgram_pkey" PRIMARY KEY ("id")
)`,
    `CREATE TABLE IF NOT EXISTS "StoreRewardRule" (
    "id" TEXT NOT NULL,
    "programId" TEXT NOT NULL,
    "kind" VARCHAR(20) NOT NULL,
    "threshold" INTEGER NOT NULL DEFAULT 0,
    "thresholdCedi" DECIMAL(12,2),
    "streakUnit" VARCHAR(5) NOT NULL DEFAULT 'WEEK',
    "graceUnits" INTEGER NOT NULL DEFAULT 0,
    "rewardId" TEXT NOT NULL,
    "repeatable" BOOLEAN NOT NULL DEFAULT false,
    "cooldownDays" INTEGER NOT NULL DEFAULT 0,
    "countFrom" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "status" VARCHAR(10) NOT NULL DEFAULT 'ACTIVE',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "StoreRewardRule_pkey" PRIMARY KEY ("id")
)`,
    `CREATE TABLE IF NOT EXISTS "StoreReward" (
    "id" TEXT NOT NULL,
    "programId" TEXT NOT NULL,
    "type" VARCHAR(20) NOT NULL,
    "title" VARCHAR(120) NOT NULL,
    "description" VARCHAR(300),
    "percentOff" DECIMAL(5,2),
    "amountOffCedi" DECIMAL(12,2),
    "minSpendCedi" DECIMAL(12,2),
    "productId" TEXT,
    "itemName" VARCHAR(120),
    "bundleItems" JSONB,
    "bundlePriceCedi" DECIMAL(12,2),
    "faceValueCedi" DECIMAL(12,2) NOT NULL,
    "validDays" INTEGER NOT NULL,
    "totalIssueCap" INTEGER,
    "perCustomerCap" INTEGER,
    "issuedCount" INTEGER NOT NULL DEFAULT 0,
    "drawPrize" BOOLEAN NOT NULL DEFAULT false,
    "status" VARCHAR(10) NOT NULL DEFAULT 'ACTIVE',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "StoreReward_pkey" PRIMARY KEY ("id")
)`,
    `CREATE TABLE IF NOT EXISTS "StoreRewardGrant" (
    "id" TEXT NOT NULL,
    "programId" TEXT NOT NULL,
    "businessProfileId" TEXT NOT NULL,
    "userId" INTEGER NOT NULL,
    "rewardId" TEXT NOT NULL,
    "ruleId" TEXT,
    "drawId" TEXT,
    "source" VARCHAR(10) NOT NULL DEFAULT 'RULE',
    "idempotencyKey" VARCHAR(200) NOT NULL,
    "programVersion" INTEGER NOT NULL,
    "faceValueCedi" DECIMAL(12,2) NOT NULL,
    "status" VARCHAR(10) NOT NULL DEFAULT 'AVAILABLE',
    "grantedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "codeHash" VARCHAR(64),
    "codeExpiresAt" TIMESTAMP(3),
    "redeemedAt" TIMESTAMP(3),
    "redeemedByUserId" INTEGER,
    "redeemedOrderId" TEXT,
    "redemptionKey" VARCHAR(100),
    "discountCedi" DECIMAL(12,2),
    "revokedAt" TIMESTAMP(3),
    "revokedReason" VARCHAR(300),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "StoreRewardGrant_pkey" PRIMARY KEY ("id")
)`,
    `CREATE TABLE IF NOT EXISTS "StoreRewardEvent" (
    "id" TEXT NOT NULL,
    "businessProfileId" TEXT,
    "userId" INTEGER,
    "actorUserId" INTEGER,
    "type" VARCHAR(30) NOT NULL,
    "grantId" TEXT,
    "drawId" TEXT,
    "detail" JSONB NOT NULL DEFAULT '{}',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "StoreRewardEvent_pkey" PRIMARY KEY ("id")
)`,
    `CREATE TABLE IF NOT EXISTS "StoreRewardDraw" (
    "id" TEXT NOT NULL,
    "businessProfileId" TEXT NOT NULL,
    "weekKey" VARCHAR(10) NOT NULL,
    "weekStart" TIMESTAMP(3) NOT NULL,
    "weekEnd" TIMESTAMP(3) NOT NULL,
    "status" VARCHAR(10) NOT NULL,
    "skipReason" VARCHAR(100),
    "algorithm" VARCHAR(30) NOT NULL,
    "seed" VARCHAR(64) NOT NULL,
    "seedCommitment" VARCHAR(64) NOT NULL,
    "entries" JSONB NOT NULL DEFAULT '[]',
    "winners" JSONB NOT NULL DEFAULT '[]',
    "budgetCedi" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "spentCedi" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "triggeredById" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "StoreRewardDraw_pkey" PRIMARY KEY ("id")
)`,
    `CREATE TABLE IF NOT EXISTS "StoreRewardPreference" (
    "userId" INTEGER NOT NULL,
    "nameInDraw" BOOLEAN NOT NULL DEFAULT false,
    "notify" BOOLEAN NOT NULL DEFAULT true,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "StoreRewardPreference_pkey" PRIMARY KEY ("userId")
)`,
    `CREATE UNIQUE INDEX IF NOT EXISTS "StoreRewardProgram_businessProfileId_key" ON "StoreRewardProgram"("businessProfileId")`,
    `CREATE INDEX IF NOT EXISTS "StoreRewardRule_programId_status_idx" ON "StoreRewardRule"("programId", "status")`,
    `CREATE INDEX IF NOT EXISTS "StoreReward_programId_status_idx" ON "StoreReward"("programId", "status")`,
    `CREATE UNIQUE INDEX IF NOT EXISTS "StoreRewardGrant_idempotencyKey_key" ON "StoreRewardGrant"("idempotencyKey")`,
    `CREATE UNIQUE INDEX IF NOT EXISTS "StoreRewardGrant_codeHash_key" ON "StoreRewardGrant"("codeHash")`,
    `CREATE INDEX IF NOT EXISTS "StoreRewardGrant_userId_status_idx" ON "StoreRewardGrant"("userId", "status")`,
    `CREATE INDEX IF NOT EXISTS "StoreRewardGrant_businessProfileId_status_idx" ON "StoreRewardGrant"("businessProfileId", "status")`,
    `CREATE INDEX IF NOT EXISTS "StoreRewardGrant_businessProfileId_userId_grantedAt_idx" ON "StoreRewardGrant"("businessProfileId", "userId", "grantedAt")`,
    `CREATE UNIQUE INDEX IF NOT EXISTS "StoreRewardGrant_businessProfileId_redemptionKey_key" ON "StoreRewardGrant"("businessProfileId", "redemptionKey")`,
    `CREATE INDEX IF NOT EXISTS "StoreRewardEvent_businessProfileId_createdAt_idx" ON "StoreRewardEvent"("businessProfileId", "createdAt")`,
    `CREATE INDEX IF NOT EXISTS "StoreRewardEvent_actorUserId_type_createdAt_idx" ON "StoreRewardEvent"("actorUserId", "type", "createdAt")`,
    `CREATE INDEX IF NOT EXISTS "StoreRewardEvent_grantId_idx" ON "StoreRewardEvent"("grantId")`,
    `CREATE INDEX IF NOT EXISTS "StoreRewardDraw_businessProfileId_createdAt_idx" ON "StoreRewardDraw"("businessProfileId", "createdAt")`,
    `CREATE UNIQUE INDEX IF NOT EXISTS "StoreRewardDraw_businessProfileId_weekKey_key" ON "StoreRewardDraw"("businessProfileId", "weekKey")`,
    `DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint con JOIN pg_class cl ON cl.oid = con.conrelid
                 JOIN pg_namespace n ON n.oid = cl.relnamespace
                 WHERE con.conname = 'StoreRewardProgram_businessProfileId_fkey' AND cl.relname = 'StoreRewardProgram' AND n.nspname = current_schema()) THEN
    ALTER TABLE "StoreRewardProgram" ADD CONSTRAINT "StoreRewardProgram_businessProfileId_fkey" FOREIGN KEY ("businessProfileId") REFERENCES "BusinessProfile"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$`,
    `DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint con JOIN pg_class cl ON cl.oid = con.conrelid
                 JOIN pg_namespace n ON n.oid = cl.relnamespace
                 WHERE con.conname = 'StoreRewardRule_programId_fkey' AND cl.relname = 'StoreRewardRule' AND n.nspname = current_schema()) THEN
    ALTER TABLE "StoreRewardRule" ADD CONSTRAINT "StoreRewardRule_programId_fkey" FOREIGN KEY ("programId") REFERENCES "StoreRewardProgram"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$`,
    `DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint con JOIN pg_class cl ON cl.oid = con.conrelid
                 JOIN pg_namespace n ON n.oid = cl.relnamespace
                 WHERE con.conname = 'StoreReward_programId_fkey' AND cl.relname = 'StoreReward' AND n.nspname = current_schema()) THEN
    ALTER TABLE "StoreReward" ADD CONSTRAINT "StoreReward_programId_fkey" FOREIGN KEY ("programId") REFERENCES "StoreRewardProgram"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$`,
    `DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint con JOIN pg_class cl ON cl.oid = con.conrelid
                 JOIN pg_namespace n ON n.oid = cl.relnamespace
                 WHERE con.conname = 'StoreRewardGrant_programId_fkey' AND cl.relname = 'StoreRewardGrant' AND n.nspname = current_schema()) THEN
    ALTER TABLE "StoreRewardGrant" ADD CONSTRAINT "StoreRewardGrant_programId_fkey" FOREIGN KEY ("programId") REFERENCES "StoreRewardProgram"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$`,
]);

module.exports = { STORE_REWARDS_DDL, STORE_REWARDS_TABLES };
