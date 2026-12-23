-- Shared bills and "pay for me" (2026-12-07).
-- Same DDL as infra/lib/sharedBillDdl.js, which the business-os overlay applies
-- in the release chain and at boot.

ALTER TYPE "DirectMessageType" ADD VALUE IF NOT EXISTS 'BILL_PAY_REQUEST';

DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = 'GlobalSettings' AND column_name = 'sharedBillsEnabled') THEN
      PERFORM set_config('lock_timeout', '10s', true);
      ALTER TABLE "GlobalSettings" ADD COLUMN "sharedBillsEnabled" BOOLEAN NOT NULL DEFAULT false;
    END IF;
  END $$;

CREATE TABLE IF NOT EXISTS "DineInTabGuest" (
    "id" TEXT NOT NULL,
    "dineInTabId" TEXT NOT NULL,
    "userId" INTEGER NOT NULL,
    "status" VARCHAR(16) NOT NULL DEFAULT 'ACTIVE',
    "joinedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "endedAt" TIMESTAMP(3),
    "endedBy" INTEGER,
    CONSTRAINT "DineInTabGuest_pkey" PRIMARY KEY ("id")
  );

CREATE INDEX IF NOT EXISTS "DineInTabGuest_userId_status_idx" ON "DineInTabGuest"("userId", "status");

CREATE UNIQUE INDEX IF NOT EXISTS "DineInTabGuest_dineInTabId_userId_key" ON "DineInTabGuest"("dineInTabId", "userId");

DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint c
        JOIN pg_catalog.pg_class t ON t.oid = c.conrelid
        JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
        WHERE n.nspname = current_schema() AND t.relname = 'DineInTabGuest' AND c.conname = 'DineInTabGuest_dineInTabId_fkey') THEN
      PERFORM set_config('lock_timeout', '10s', true);
      ALTER TABLE "DineInTabGuest" ADD CONSTRAINT "DineInTabGuest_dineInTabId_fkey"
        FOREIGN KEY ("dineInTabId") REFERENCES "DineInTab"("id") ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;
  END $$;

DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint c
        JOIN pg_catalog.pg_class t ON t.oid = c.conrelid
        JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
        WHERE n.nspname = current_schema() AND t.relname = 'DineInTabGuest' AND c.conname = 'ck_dineintabguest_status') THEN
      ALTER TABLE "DineInTabGuest" ADD CONSTRAINT "ck_dineintabguest_status" CHECK ("status" IN ('ACTIVE', 'REMOVED', 'LEFT'));
    END IF;
  END $$;

-- Who had a line, when someone at the table said so.
CREATE TABLE IF NOT EXISTS "DineInTabLineSplit" (
    "id" TEXT NOT NULL,
    "dineInTabId" TEXT NOT NULL,
    "itemId" TEXT NOT NULL,
    "ownerIds" INTEGER[],
    "updatedById" INTEGER NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "DineInTabLineSplit_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "DineInTabLineSplit_itemId_key" ON "DineInTabLineSplit"("itemId");
CREATE INDEX IF NOT EXISTS "DineInTabLineSplit_dineInTabId_idx" ON "DineInTabLineSplit"("dineInTabId");

CREATE TABLE IF NOT EXISTS "SharedBill" (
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
  );

CREATE INDEX IF NOT EXISTS "SharedBill_businessProfileId_status_idx" ON "SharedBill"("businessProfileId", "status");

CREATE INDEX IF NOT EXISTS "SharedBill_ownerId_idx" ON "SharedBill"("ownerId");

CREATE UNIQUE INDEX IF NOT EXISTS "SharedBill_subjectType_subjectId_key" ON "SharedBill"("subjectType", "subjectId");

DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint c
        JOIN pg_catalog.pg_class t ON t.oid = c.conrelid
        JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
        WHERE n.nspname = current_schema() AND t.relname = 'SharedBill' AND c.conname = 'ck_sharedbill_money') THEN
      ALTER TABLE "SharedBill" ADD CONSTRAINT "ck_sharedbill_money" CHECK (
        "currency" = 'GHS' AND "subtotalGhs" >= 0 AND "taxTotalGhs" >= 0 AND "totalGhs" > 0
        AND "paidGhs" >= 0 AND "paidGhs" <= "totalGhs"
        AND ("status" <> 'PAID' OR "paidGhs" = "totalGhs"));
    END IF;
  END $$;

DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint c
        JOIN pg_catalog.pg_class t ON t.oid = c.conrelid
        JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
        WHERE n.nspname = current_schema() AND t.relname = 'SharedBill' AND c.conname = 'ck_sharedbill_modes') THEN
      ALTER TABLE "SharedBill" ADD CONSTRAINT "ck_sharedbill_modes" CHECK (
        "splitMode" IN ('WHOLE', 'EVEN', 'BY_ITEM', 'CUSTOM') AND "status" IN ('OPEN', 'PAID'));
    END IF;
  END $$;

CREATE TABLE IF NOT EXISTS "SharedBillShare" (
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
  );

CREATE INDEX IF NOT EXISTS "SharedBillShare_billId_status_idx" ON "SharedBillShare"("billId", "status");

CREATE UNIQUE INDEX IF NOT EXISTS "SharedBillShare_billId_userId_key" ON "SharedBillShare"("billId", "userId");

DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint c
        JOIN pg_catalog.pg_class t ON t.oid = c.conrelid
        JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
        WHERE n.nspname = current_schema() AND t.relname = 'SharedBillShare' AND c.conname = 'SharedBillShare_billId_fkey') THEN
      ALTER TABLE "SharedBillShare" ADD CONSTRAINT "SharedBillShare_billId_fkey" FOREIGN KEY ("billId") REFERENCES "SharedBill"("id") ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;
  END $$;

DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint c
        JOIN pg_catalog.pg_class t ON t.oid = c.conrelid
        JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
        WHERE n.nspname = current_schema() AND t.relname = 'SharedBillShare' AND c.conname = 'ck_sharedbillshare_state') THEN
      ALTER TABLE "SharedBillShare" ADD CONSTRAINT "ck_sharedbillshare_state" CHECK (
        "amountGhs" > 0 AND "status" IN ('UNPAID', 'PAID')
        AND ("status" <> 'PAID' OR ("paidById" IS NOT NULL AND "paidAt" IS NOT NULL)));
    END IF;
  END $$;

CREATE TABLE IF NOT EXISTS "SharedBillPayment" (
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
  );

CREATE UNIQUE INDEX IF NOT EXISTS "SharedBillPayment_shareId_key" ON "SharedBillPayment"("shareId");

CREATE UNIQUE INDEX IF NOT EXISTS "SharedBillPayment_payRequestId_key" ON "SharedBillPayment"("payRequestId");

CREATE UNIQUE INDEX IF NOT EXISTS "SharedBillPayment_receiptRef_key" ON "SharedBillPayment"("receiptRef");

CREATE UNIQUE INDEX IF NOT EXISTS "SharedBillPayment_ledgerKey_key" ON "SharedBillPayment"("ledgerKey");

CREATE INDEX IF NOT EXISTS "SharedBillPayment_billId_idx" ON "SharedBillPayment"("billId");

CREATE INDEX IF NOT EXISTS "SharedBillPayment_payerId_idx" ON "SharedBillPayment"("payerId");

CREATE INDEX IF NOT EXISTS "SharedBillPayment_onBehalfOfId_idx" ON "SharedBillPayment"("onBehalfOfId");

DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint c
        JOIN pg_catalog.pg_class t ON t.oid = c.conrelid
        JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
        WHERE n.nspname = current_schema() AND t.relname = 'SharedBillPayment' AND c.conname = 'SharedBillPayment_billId_fkey') THEN
      ALTER TABLE "SharedBillPayment" ADD CONSTRAINT "SharedBillPayment_billId_fkey" FOREIGN KEY ("billId") REFERENCES "SharedBill"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
    END IF;
  END $$;

DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint c
        JOIN pg_catalog.pg_class t ON t.oid = c.conrelid
        JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
        WHERE n.nspname = current_schema() AND t.relname = 'SharedBillPayment' AND c.conname = 'SharedBillPayment_shareId_fkey') THEN
      ALTER TABLE "SharedBillPayment" ADD CONSTRAINT "SharedBillPayment_shareId_fkey" FOREIGN KEY ("shareId") REFERENCES "SharedBillShare"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
    END IF;
  END $$;

DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint c
        JOIN pg_catalog.pg_class t ON t.oid = c.conrelid
        JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
        WHERE n.nspname = current_schema() AND t.relname = 'SharedBillPayment' AND c.conname = 'ck_sharedbillpayment_money') THEN
      ALTER TABLE "SharedBillPayment" ADD CONSTRAINT "ck_sharedbillpayment_money" CHECK (
        "amountGhs" > 0 AND "feeGhs" >= 0 AND "businessReceivesGhs" >= 0
        AND "amountGhs" = "feeGhs" + "businessReceivesGhs");
    END IF;
  END $$;

CREATE TABLE IF NOT EXISTS "SharedBillPayRequest" (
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
  );

CREATE UNIQUE INDEX IF NOT EXISTS "SharedBillPayRequest_messageId_key" ON "SharedBillPayRequest"("messageId");

CREATE INDEX IF NOT EXISTS "SharedBillPayRequest_shareId_status_idx" ON "SharedBillPayRequest"("shareId", "status");

CREATE INDEX IF NOT EXISTS "SharedBillPayRequest_payerId_status_idx" ON "SharedBillPayRequest"("payerId", "status");

CREATE INDEX IF NOT EXISTS "SharedBillPayRequest_requesterId_idx" ON "SharedBillPayRequest"("requesterId");

DO $$ BEGIN
    IF to_regclass(quote_ident(current_schema()) || '."SharedBillPayRequest_one_pending_per_share_key"') IS NULL THEN
      CREATE UNIQUE INDEX "SharedBillPayRequest_one_pending_per_share_key"
        ON "SharedBillPayRequest"("shareId") WHERE "status" = 'PENDING';
    END IF;
  END $$;

DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint c
        JOIN pg_catalog.pg_class t ON t.oid = c.conrelid
        JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
        WHERE n.nspname = current_schema() AND t.relname = 'SharedBillPayRequest' AND c.conname = 'SharedBillPayRequest_billId_fkey') THEN
      ALTER TABLE "SharedBillPayRequest" ADD CONSTRAINT "SharedBillPayRequest_billId_fkey" FOREIGN KEY ("billId") REFERENCES "SharedBill"("id") ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;
  END $$;

DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint c
        JOIN pg_catalog.pg_class t ON t.oid = c.conrelid
        JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
        WHERE n.nspname = current_schema() AND t.relname = 'SharedBillPayRequest' AND c.conname = 'SharedBillPayRequest_shareId_fkey') THEN
      ALTER TABLE "SharedBillPayRequest" ADD CONSTRAINT "SharedBillPayRequest_shareId_fkey" FOREIGN KEY ("shareId") REFERENCES "SharedBillShare"("id") ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;
  END $$;

DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint c
        JOIN pg_catalog.pg_class t ON t.oid = c.conrelid
        JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
        WHERE n.nspname = current_schema() AND t.relname = 'SharedBillPayRequest' AND c.conname = 'ck_sharedbillpayrequest_state') THEN
      ALTER TABLE "SharedBillPayRequest" ADD CONSTRAINT "ck_sharedbillpayrequest_state" CHECK (
        "amountGhs" > 0 AND "requesterId" <> "payerId"
        AND "status" IN ('PENDING', 'PAID', 'DECLINED', 'CANCELLED', 'EXPIRED'));
    END IF;
  END $$;
