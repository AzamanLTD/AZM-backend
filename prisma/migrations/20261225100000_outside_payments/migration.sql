-- Paying a business outside Azaman: one record per bill, whatever kind of bill
-- it is, one row for every proof the customer sent, and its pictures. Additive
-- only: three new tables and two empty columns.
SET lock_timeout = '5s';

BEGIN;

CREATE TABLE "OutsidePayment" (
  "id" TEXT NOT NULL,
  "kind" VARCHAR(16) NOT NULL,
  "billId" TEXT NOT NULL,
  "business" TEXT NOT NULL,
  "outlet" TEXT,
  "owner" INTEGER NOT NULL,
  "payer" INTEGER NOT NULL,
  "amount" DECIMAL(20,2) NOT NULL,
  "received" DECIMAL(20,2) NOT NULL DEFAULT 0,
  "status" VARCHAR(16) NOT NULL,
  "version" INTEGER NOT NULL DEFAULT 1,
  "test" BOOLEAN NOT NULL DEFAULT false,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "confirmedAt" TIMESTAMPTZ(3),
  CONSTRAINT "OutsidePayment_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "OutsidePayment_kind_check" CHECK ("kind" IN ('INVOICE','TABLE','TABLE_SHARE','ORDER','STAY','SEAT')),
  CONSTRAINT "OutsidePayment_status_check" CHECK ("status" IN ('WAITING','PROBLEM','CONFIRMED')),
  CONSTRAINT "OutsidePayment_money_check" CHECK ("amount" > 0 AND "received" >= 0 AND ("status" <> 'CONFIRMED' OR "received" = "amount")),
  CONSTRAINT "OutsidePayment_business_fkey" FOREIGN KEY ("business") REFERENCES "BusinessProfile"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "OutsidePayment_kind_billId_key" ON "OutsidePayment"("kind", "billId");
CREATE INDEX "OutsidePayment_business_status_updatedAt_idx" ON "OutsidePayment"("business", "status", "updatedAt");
CREATE INDEX "OutsidePayment_payer_updatedAt_idx" ON "OutsidePayment"("payer", "updatedAt");

CREATE TABLE "OutsidePaymentAttempt" (
  "id" TEXT NOT NULL,
  "paymentId" TEXT NOT NULL,
  "business" TEXT NOT NULL,
  "number" INTEGER NOT NULL,
  "proof" VARCHAR(8) NOT NULL,
  "due" DECIMAL(20,2) NOT NULL,
  "details" TEXT,
  "transactionHash" VARCHAR(64),
  "revision" TEXT,
  "method" VARCHAR(8) NOT NULL,
  "paidToOldDetails" BOOLEAN NOT NULL DEFAULT false,
  "status" VARCHAR(16) NOT NULL DEFAULT 'WAITING',
  "received" DECIMAL(20,2),
  "reason" VARCHAR(16),
  "note" TEXT,
  "reviewedBy" INTEGER,
  "reviewedAt" TIMESTAMPTZ(3),
  "nudges" INTEGER NOT NULL DEFAULT 0,
  "nudgedAt" TIMESTAMPTZ(3),
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "OutsidePaymentAttempt_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "OutsidePaymentAttempt_proof_check" CHECK ("proof" IN ('PICTURE','DETAILS')),
  CONSTRAINT "OutsidePaymentAttempt_status_check" CHECK ("status" IN ('WAITING','PROBLEM','CONFIRMED')),
  CONSTRAINT "OutsidePaymentAttempt_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "OutsidePayment"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "OutsidePaymentAttempt_paymentId_number_key" ON "OutsidePaymentAttempt"("paymentId", "number");
CREATE INDEX "OutsidePaymentAttempt_business_transactionHash_idx" ON "OutsidePaymentAttempt"("business", "transactionHash");

CREATE TABLE "OutsidePaymentPicture" (
  "id" TEXT NOT NULL,
  "paymentId" TEXT NOT NULL,
  "attemptId" TEXT NOT NULL,
  "business" TEXT NOT NULL,
  "number" INTEGER NOT NULL,
  "image" TEXT,
  "sha256" VARCHAR(64),
  CONSTRAINT "OutsidePaymentPicture_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "OutsidePaymentPicture_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "OutsidePayment"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "OutsidePaymentPicture_attemptId_fkey" FOREIGN KEY ("attemptId") REFERENCES "OutsidePaymentAttempt"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "OutsidePaymentPicture_attemptId_number_key" ON "OutsidePaymentPicture"("attemptId", "number");
CREATE INDEX "OutsidePaymentPicture_paymentId_idx" ON "OutsidePaymentPicture"("paymentId");
CREATE INDEX "OutsidePaymentPicture_sha256_idx" ON "OutsidePaymentPicture"("sha256");

ALTER TABLE "ShopPaymentActivity"
  ADD COLUMN "billKind" VARCHAR(16),
  ADD COLUMN "billId" TEXT;
CREATE INDEX "ShopPaymentActivity_billKind_billId_idx" ON "ShopPaymentActivity"("billKind", "billId");

COMMIT;
