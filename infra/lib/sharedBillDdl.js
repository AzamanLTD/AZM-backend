// infra/lib/sharedBillDdl.js
// =============================================================================
// Shared bills and "pay for me" (2026-12-07).
//
// Friends at one restaurant table share one tab and can split its bill; anyone
// with a share can send it to an Azaman friend in chat to pay for them. This
// adds:
//
//   • DirectMessageType value BILL_PAY_REQUEST (the chat card).
//   • GlobalSettings."sharedBillsEnabled" BOOLEAN NOT NULL DEFAULT false: the
//     admin switch. Off, nothing below is used.
//   • DineInTabGuest: the other Azaman users at a host's table.
//   • DineInTabLineSplit: who had a line, when someone at the table said so.
//   • SharedBill, SharedBillShare, SharedBillPayment, SharedBillPayRequest:
//     one bill (in cedis) per subject, its shares, the payments made for them
//     and the requests sent to friends.
//   • CHECKs that money columns are never negative, a bill is never paid past
//     its total and a payment's parts add up; and a partial unique index that
//     allows one PENDING request per share at a time.
//
// Applied by infra/install-business-os-overlay.js, which runs in the release
// chain AND at every boot (src/boot/businessOS.js). Like tableScanDdl.js, each
// step that touches an EXISTING table reads the catalogue first, so on a
// converged database these statements take no lock on DineInTab or
// GlobalSettings; a step that does alter one waits at most LOCK_TIMEOUT.
// The new tables are created with IF NOT EXISTS (nobody else uses them yet).
//
// Names match what `prisma db push` gives the same schema, so the two paths
// converge. Same DDL as prisma/migrations/20261207210000_shared_bills.
// =============================================================================
'use strict';

const { LOCK_TIMEOUT } = require('./walkInTabDdl');

const LIMIT_LOCK_WAIT = `PERFORM set_config('lock_timeout', '${LOCK_TIMEOUT}', true);`;

const columnMissing = (table, column) => `NOT EXISTS (SELECT 1 FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = '${table}' AND column_name = '${column}')`;

const constraintMissing = (table, name) => `NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint c
        JOIN pg_catalog.pg_class t ON t.oid = c.conrelid
        JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
        WHERE n.nspname = current_schema() AND t.relname = '${table}' AND c.conname = '${name}')`;

const indexMissing = (name) => `to_regclass(quote_ident(current_schema()) || '."${name}"') IS NULL`;

// A constraint on one of the NEW tables (nobody else holds a lock there).
const addConstraint = (table, name, definition) => `DO $$ BEGIN
    IF ${constraintMissing(table, name)} THEN
      ALTER TABLE "${table}" ADD CONSTRAINT "${name}" ${definition};
    END IF;
  END $$;`;

const SHARED_BILL_DDL = Object.freeze([
    `ALTER TYPE "DirectMessageType" ADD VALUE IF NOT EXISTS 'BILL_PAY_REQUEST';`,

    `DO $$ BEGIN
    IF ${columnMissing('GlobalSettings', 'sharedBillsEnabled')} THEN
      ${LIMIT_LOCK_WAIT}
      ALTER TABLE "GlobalSettings" ADD COLUMN "sharedBillsEnabled" BOOLEAN NOT NULL DEFAULT false;
    END IF;
  END $$;`,

    `CREATE TABLE IF NOT EXISTS "DineInTabGuest" (
    "id" TEXT NOT NULL,
    "dineInTabId" TEXT NOT NULL,
    "userId" INTEGER NOT NULL,
    "status" VARCHAR(16) NOT NULL DEFAULT 'ACTIVE',
    "joinedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "endedAt" TIMESTAMP(3),
    "endedBy" INTEGER,
    CONSTRAINT "DineInTabGuest_pkey" PRIMARY KEY ("id")
  );`,
    'CREATE INDEX IF NOT EXISTS "DineInTabGuest_userId_status_idx" ON "DineInTabGuest"("userId", "status");',
    'CREATE UNIQUE INDEX IF NOT EXISTS "DineInTabGuest_dineInTabId_userId_key" ON "DineInTabGuest"("dineInTabId", "userId");',
    // The foreign key to DineInTab takes a lock on DineInTab: catalogue first.
    `DO $$ BEGIN
    IF ${constraintMissing('DineInTabGuest', 'DineInTabGuest_dineInTabId_fkey')} THEN
      ${LIMIT_LOCK_WAIT}
      ALTER TABLE "DineInTabGuest" ADD CONSTRAINT "DineInTabGuest_dineInTabId_fkey"
        FOREIGN KEY ("dineInTabId") REFERENCES "DineInTab"("id") ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;
  END $$;`,
    addConstraint('DineInTabGuest', 'ck_dineintabguest_status', `CHECK ("status" IN ('ACTIVE', 'REMOVED', 'LEFT'))`),

    `CREATE TABLE IF NOT EXISTS "DineInTabLineSplit" (
    "id" TEXT NOT NULL,
    "dineInTabId" TEXT NOT NULL,
    "itemId" TEXT NOT NULL,
    "ownerIds" INTEGER[],
    "updatedById" INTEGER NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "DineInTabLineSplit_pkey" PRIMARY KEY ("id")
  );`,
    'CREATE UNIQUE INDEX IF NOT EXISTS "DineInTabLineSplit_itemId_key" ON "DineInTabLineSplit"("itemId");',
    'CREATE INDEX IF NOT EXISTS "DineInTabLineSplit_dineInTabId_idx" ON "DineInTabLineSplit"("dineInTabId");',

    `CREATE TABLE IF NOT EXISTS "SharedBill" (
    "id" TEXT NOT NULL,
    "subjectType" VARCHAR(32) NOT NULL,
    "subjectId" TEXT NOT NULL,
    "businessProfileId" TEXT NOT NULL,
    "ownerId" INTEGER NOT NULL,
    "currency" VARCHAR(8) NOT NULL DEFAULT 'GHS',
    "subtotalGhs" DECIMAL(20,2) NOT NULL,
    "taxTotalGhs" DECIMAL(20,2) NOT NULL DEFAULT 0,
    "totalGhs" DECIMAL(20,2) NOT NULL,
    "paidGhs" DECIMAL(20,2) NOT NULL DEFAULT 0,
    "splitMode" VARCHAR(16) NOT NULL DEFAULT 'BY_ITEM',
    "status" VARCHAR(16) NOT NULL DEFAULT 'OPEN',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "paidAt" TIMESTAMP(3),
    CONSTRAINT "SharedBill_pkey" PRIMARY KEY ("id")
  );`,
    'CREATE INDEX IF NOT EXISTS "SharedBill_businessProfileId_status_idx" ON "SharedBill"("businessProfileId", "status");',
    'CREATE INDEX IF NOT EXISTS "SharedBill_ownerId_idx" ON "SharedBill"("ownerId");',
    'CREATE UNIQUE INDEX IF NOT EXISTS "SharedBill_subjectType_subjectId_key" ON "SharedBill"("subjectType", "subjectId");',
    addConstraint('SharedBill', 'ck_sharedbill_money', `CHECK (
        "currency" = 'GHS' AND "subtotalGhs" >= 0 AND "taxTotalGhs" >= 0 AND "totalGhs" > 0
        AND "paidGhs" >= 0 AND "paidGhs" <= "totalGhs"
        AND ("status" <> 'PAID' OR "paidGhs" = "totalGhs"))`),
    addConstraint('SharedBill', 'ck_sharedbill_modes', `CHECK (
        "splitMode" IN ('WHOLE', 'EVEN', 'BY_ITEM', 'CUSTOM') AND "status" IN ('OPEN', 'PAID'))`),

    `CREATE TABLE IF NOT EXISTS "SharedBillShare" (
    "id" TEXT NOT NULL,
    "billId" TEXT NOT NULL,
    "userId" INTEGER NOT NULL,
    "amountGhs" DECIMAL(20,2) NOT NULL,
    "status" VARCHAR(16) NOT NULL DEFAULT 'UNPAID',
    "breakdown" JSONB,
    "paidById" INTEGER,
    "paidAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "SharedBillShare_pkey" PRIMARY KEY ("id")
  );`,
    'CREATE INDEX IF NOT EXISTS "SharedBillShare_billId_status_idx" ON "SharedBillShare"("billId", "status");',
    'CREATE UNIQUE INDEX IF NOT EXISTS "SharedBillShare_billId_userId_key" ON "SharedBillShare"("billId", "userId");',
    addConstraint('SharedBillShare', 'SharedBillShare_billId_fkey',
        'FOREIGN KEY ("billId") REFERENCES "SharedBill"("id") ON DELETE CASCADE ON UPDATE CASCADE'),
    addConstraint('SharedBillShare', 'ck_sharedbillshare_state', `CHECK (
        "amountGhs" > 0 AND "status" IN ('UNPAID', 'PAID')
        AND ("status" <> 'PAID' OR ("paidById" IS NOT NULL AND "paidAt" IS NOT NULL)))`),

    `CREATE TABLE IF NOT EXISTS "SharedBillPayment" (
    "id" TEXT NOT NULL,
    "billId" TEXT NOT NULL,
    "shareId" TEXT NOT NULL,
    "payerId" INTEGER NOT NULL,
    "onBehalfOfId" INTEGER NOT NULL,
    "amountGhs" DECIMAL(20,2) NOT NULL,
    "feeGhs" DECIMAL(20,2) NOT NULL DEFAULT 0,
    "businessReceivesGhs" DECIMAL(20,2) NOT NULL,
    "payRequestId" TEXT,
    "receiptRef" VARCHAR(32) NOT NULL,
    "ledgerKey" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "SharedBillPayment_pkey" PRIMARY KEY ("id")
  );`,
    'CREATE UNIQUE INDEX IF NOT EXISTS "SharedBillPayment_shareId_key" ON "SharedBillPayment"("shareId");',
    'CREATE UNIQUE INDEX IF NOT EXISTS "SharedBillPayment_payRequestId_key" ON "SharedBillPayment"("payRequestId");',
    'CREATE UNIQUE INDEX IF NOT EXISTS "SharedBillPayment_receiptRef_key" ON "SharedBillPayment"("receiptRef");',
    'CREATE UNIQUE INDEX IF NOT EXISTS "SharedBillPayment_ledgerKey_key" ON "SharedBillPayment"("ledgerKey");',
    'CREATE INDEX IF NOT EXISTS "SharedBillPayment_billId_idx" ON "SharedBillPayment"("billId");',
    'CREATE INDEX IF NOT EXISTS "SharedBillPayment_payerId_idx" ON "SharedBillPayment"("payerId");',
    'CREATE INDEX IF NOT EXISTS "SharedBillPayment_onBehalfOfId_idx" ON "SharedBillPayment"("onBehalfOfId");',
    addConstraint('SharedBillPayment', 'SharedBillPayment_billId_fkey',
        'FOREIGN KEY ("billId") REFERENCES "SharedBill"("id") ON DELETE RESTRICT ON UPDATE CASCADE'),
    addConstraint('SharedBillPayment', 'SharedBillPayment_shareId_fkey',
        'FOREIGN KEY ("shareId") REFERENCES "SharedBillShare"("id") ON DELETE RESTRICT ON UPDATE CASCADE'),
    addConstraint('SharedBillPayment', 'ck_sharedbillpayment_money', `CHECK (
        "amountGhs" > 0 AND "feeGhs" >= 0 AND "businessReceivesGhs" >= 0
        AND "amountGhs" = "feeGhs" + "businessReceivesGhs")`),

    `CREATE TABLE IF NOT EXISTS "SharedBillPayRequest" (
    "id" TEXT NOT NULL,
    "billId" TEXT NOT NULL,
    "shareId" TEXT NOT NULL,
    "requesterId" INTEGER NOT NULL,
    "payerId" INTEGER NOT NULL,
    "friendshipId" TEXT NOT NULL,
    "messageId" TEXT,
    "amountGhs" DECIMAL(20,2) NOT NULL,
    "status" VARCHAR(16) NOT NULL DEFAULT 'PENDING',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "respondedAt" TIMESTAMP(3),
    CONSTRAINT "SharedBillPayRequest_pkey" PRIMARY KEY ("id")
  );`,
    'CREATE UNIQUE INDEX IF NOT EXISTS "SharedBillPayRequest_messageId_key" ON "SharedBillPayRequest"("messageId");',
    'CREATE INDEX IF NOT EXISTS "SharedBillPayRequest_shareId_status_idx" ON "SharedBillPayRequest"("shareId", "status");',
    'CREATE INDEX IF NOT EXISTS "SharedBillPayRequest_payerId_status_idx" ON "SharedBillPayRequest"("payerId", "status");',
    'CREATE INDEX IF NOT EXISTS "SharedBillPayRequest_requesterId_idx" ON "SharedBillPayRequest"("requesterId");',
    // One request waiting per share: sending to a second friend first cancels
    // the first card (services/sharedBillService.askFriend).
    `DO $$ BEGIN
    IF ${indexMissing('SharedBillPayRequest_one_pending_per_share_key')} THEN
      CREATE UNIQUE INDEX "SharedBillPayRequest_one_pending_per_share_key"
        ON "SharedBillPayRequest"("shareId") WHERE "status" = 'PENDING';
    END IF;
  END $$;`,
    addConstraint('SharedBillPayRequest', 'SharedBillPayRequest_billId_fkey',
        'FOREIGN KEY ("billId") REFERENCES "SharedBill"("id") ON DELETE CASCADE ON UPDATE CASCADE'),
    addConstraint('SharedBillPayRequest', 'SharedBillPayRequest_shareId_fkey',
        'FOREIGN KEY ("shareId") REFERENCES "SharedBillShare"("id") ON DELETE CASCADE ON UPDATE CASCADE'),
    addConstraint('SharedBillPayRequest', 'ck_sharedbillpayrequest_state', `CHECK (
        "amountGhs" > 0 AND "requesterId" <> "payerId"
        AND "status" IN ('PENDING', 'PAID', 'DECLINED', 'CANCELLED', 'EXPIRED'))`),
]);

module.exports = { SHARED_BILL_DDL };
