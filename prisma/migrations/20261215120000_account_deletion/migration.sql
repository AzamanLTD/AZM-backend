-- Account deletion (15 Dec 2026): the store-required in-app deletion.
--
-- THREE NEW TABLES and their indexes, plus ONE GUARD on "User". Nothing existing
-- is altered, renamed, dropped or backfilled; no foreign key is added.
-- The guard is a BEFORE UPDATE trigger that fires only for a row that is already
-- deleted or erased (WHEN OLD."isDeleted") and only when a balance would go UP,
-- and refuses that update, so no late webhook, refund or transfer can credit a
-- closed account. A live account never fires it. CREATE TRIGGER takes a short
-- lock on "User", hence the lock_timeout below: if it cannot get the lock in
-- 5 seconds it stops with nothing changed, and can be run again.
-- Safe to run twice (every statement checks first). The same DDL is in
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
    "forfeitAcknowledgedAt" TIMESTAMP(3),
    "forfeitSnapshot" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AccountDeletionRequest_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "AccountDeletionSetting" (
    "id" INTEGER NOT NULL DEFAULT 1,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "dryRun" BOOLEAN NOT NULL DEFAULT true,
    "graceDays" INTEGER NOT NULL DEFAULT 30,
    "armedById" INTEGER,
    "armedAt" TIMESTAMP(3),
    "armedHash" VARCHAR(64),
    "updatedById" INTEGER,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AccountDeletionSetting_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "UnresolvedInboundFund" (
    "id" TEXT NOT NULL,
    "userId" INTEGER NOT NULL,
    "source" VARCHAR(24) NOT NULL,
    "providerRef" VARCHAR(120) NOT NULL,
    "outputRef" VARCHAR(80) NOT NULL DEFAULT '',
    "amount" DECIMAL(20,8) NOT NULL,
    "currency" VARCHAR(8) NOT NULL,
    "status" VARCHAR(16) NOT NULL DEFAULT 'OPEN',
    "note" VARCHAR(300),
    "resolvedAt" TIMESTAMP(3),
    "resolvedById" INTEGER,
    "resolutionNote" VARCHAR(300),
    "refundReference" VARCHAR(120),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "UnresolvedInboundFund_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "UnresolvedInboundFund_source_providerRef_outputRef_key" ON "UnresolvedInboundFund"("source", "providerRef", "outputRef");

CREATE INDEX IF NOT EXISTS "UnresolvedInboundFund_status_createdAt_idx" ON "UnresolvedInboundFund"("status", "createdAt");

CREATE UNIQUE INDEX IF NOT EXISTS "AccountDeletionRequest_activeKey_key" ON "AccountDeletionRequest"("activeKey");

CREATE UNIQUE INDEX IF NOT EXISTS "AccountDeletionRequest_erasureRef_key" ON "AccountDeletionRequest"("erasureRef");

CREATE INDEX IF NOT EXISTS "AccountDeletionRequest_userId_requestedAt_idx" ON "AccountDeletionRequest"("userId", "requestedAt");

CREATE INDEX IF NOT EXISTS "AccountDeletionRequest_status_scheduledFor_idx" ON "AccountDeletionRequest"("status", "scheduledFor");

CREATE OR REPLACE FUNCTION "accountDeletionRefuseCredit"() RETURNS trigger AS $$
BEGIN
    IF NEW."availableBalance" > OLD."availableBalance"
       OR NEW."vendorUnallocatedBalance" > OLD."vendorUnallocatedBalance"
       OR NEW."escrowLockedBalance" > OLD."escrowLockedBalance"
       OR NEW."disputeEscrowBalance" > OLD."disputeEscrowBalance"
       OR NEW."nativeGhsBalance" > OLD."nativeGhsBalance"
       OR NEW."azmBalance" > OLD."azmBalance" THEN
        RAISE EXCEPTION 'ACCOUNT_ERASED: a closed account cannot be credited' USING ERRCODE = 'P0001';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'accountDeletionRefuseCredit' AND NOT tgisinternal) THEN
        CREATE TRIGGER "accountDeletionRefuseCredit"
            BEFORE UPDATE OF "availableBalance", "vendorUnallocatedBalance", "escrowLockedBalance", "disputeEscrowBalance", "nativeGhsBalance", "azmBalance"
            ON "User" FOR EACH ROW WHEN (OLD."isDeleted")
            EXECUTE FUNCTION "accountDeletionRefuseCredit"();
    END IF;
END
$$;
