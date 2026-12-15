// infra/lib/accountDeletionDdl.js
// =============================================================================
// Account deletion (15 Dec 2026): three new tables, plus one guard on "User".
//
// TABLES are additive only; each statement checks first, so running it again
// changes nothing. No existing table is touched by them, not even to add a
// foreign key.
//
// THE GUARD is the one statement set that touches an existing table, and it adds
// no column and changes no row: a BEFORE UPDATE trigger on "User" that fires
// only for a row that is already deleted or erased (WHEN OLD."isDeleted") and
// only when a balance would GO UP. It refuses that update, so no path in the
// product (a late webhook, a refund, a transfer) can credit a closed account.
// A live account never fires it. It is created once (guarded) and replaced
// safely (CREATE OR REPLACE) on a rerun.
//
// Same DDL as prisma/migrations/20261215120000_account_deletion, rendered from
// the models at the end of prisma/schema.prisma. The test
// __tests__/accountDeletion.schema.test.js keeps the three in step.
// =============================================================================
'use strict';

const ACCOUNT_DELETION_TABLES = Object.freeze(['AccountDeletionRequest', 'AccountDeletionSetting', 'UnresolvedInboundFund']);

const TABLE_DDL = Object.freeze([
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
    "forfeitAcknowledgedAt" TIMESTAMP(3),
    "forfeitSnapshot" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AccountDeletionRequest_pkey" PRIMARY KEY ("id")
);`,
    `CREATE TABLE IF NOT EXISTS "AccountDeletionSetting" (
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
);`,
    `CREATE TABLE IF NOT EXISTS "UnresolvedInboundFund" (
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
);`,
    `CREATE UNIQUE INDEX IF NOT EXISTS "UnresolvedInboundFund_source_providerRef_outputRef_key" ON "UnresolvedInboundFund"("source", "providerRef", "outputRef");`,
    `CREATE INDEX IF NOT EXISTS "UnresolvedInboundFund_status_createdAt_idx" ON "UnresolvedInboundFund"("status", "createdAt");`,
    `CREATE UNIQUE INDEX IF NOT EXISTS "AccountDeletionRequest_activeKey_key" ON "AccountDeletionRequest"("activeKey");`,
    `CREATE UNIQUE INDEX IF NOT EXISTS "AccountDeletionRequest_erasureRef_key" ON "AccountDeletionRequest"("erasureRef");`,
    `CREATE INDEX IF NOT EXISTS "AccountDeletionRequest_userId_requestedAt_idx" ON "AccountDeletionRequest"("userId", "requestedAt");`,
    `CREATE INDEX IF NOT EXISTS "AccountDeletionRequest_status_scheduledFor_idx" ON "AccountDeletionRequest"("status", "scheduledFor");`,
]);

// The guard on "User". ERRCODE P0001 (raise_exception) with the text
// ACCOUNT_ERASED, so a caller can tell why. WHEN (OLD."isDeleted") keeps it off
// the path of every live account.
const GUARD_DDL = Object.freeze([
    `CREATE OR REPLACE FUNCTION "accountDeletionRefuseCredit"() RETURNS trigger AS $$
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
$$ LANGUAGE plpgsql;`,
    `DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'accountDeletionRefuseCredit' AND NOT tgisinternal) THEN
        CREATE TRIGGER "accountDeletionRefuseCredit"
            BEFORE UPDATE OF "availableBalance", "vendorUnallocatedBalance", "escrowLockedBalance", "disputeEscrowBalance", "nativeGhsBalance", "azmBalance"
            ON "User" FOR EACH ROW WHEN (OLD."isDeleted")
            EXECUTE FUNCTION "accountDeletionRefuseCredit"();
    END IF;
END
$$;`,
]);

const ACCOUNT_DELETION_DDL = Object.freeze([...TABLE_DDL, ...GUARD_DDL]);

// Columns each table must have, in table order (the db-push render).
const EXPECTED_COLUMNS = Object.freeze({
    AccountDeletionRequest: [
        'id', 'userId', 'activeKey', 'erasureRef', 'status', 'reasonCode', 'requestedAt', 'scheduledFor',
        'nextAttemptAt', 'attempts', 'lastError', 'lastBlockers', 'lastCheckedAt', 'dryRunReport',
        'processingStartedAt', 'cancelledAt', 'completedAt', 'summary', 'forfeitAcknowledgedAt', 'forfeitSnapshot', 'createdAt', 'updatedAt',
    ],
    AccountDeletionSetting: ['id', 'enabled', 'dryRun', 'graceDays', 'armedById', 'armedAt', 'armedHash', 'updatedById', 'updatedAt'],
    UnresolvedInboundFund: ['id', 'userId', 'source', 'providerRef', 'outputRef', 'amount', 'currency', 'status', 'note', 'resolvedAt', 'resolvedById', 'resolutionNote', 'refundReference', 'createdAt', 'updatedAt'],
});

const REQUIRED_INDEXES = Object.freeze([
    'AccountDeletionRequest_activeKey_key',
    'AccountDeletionRequest_erasureRef_key',
    'UnresolvedInboundFund_source_providerRef_outputRef_key',
]);

module.exports = { ACCOUNT_DELETION_DDL, ACCOUNT_DELETION_TABLES, TABLE_DDL, GUARD_DDL, EXPECTED_COLUMNS, REQUIRED_INDEXES };
