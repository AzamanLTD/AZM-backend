-- Payments to check: where a customer was told to pay stays readable after the
-- business changes its account, a confirmed payment can be given back in full or
-- in part, and the business's notices can open a payment. Additive only: two new
-- tables, one more kind of notice, and a rule about refunds that allows more.
SET lock_timeout = '5s';

BEGIN;

-- Every version of the details a business ever used. Written once, never changed.
CREATE TABLE "ShopReceivingAccountVersion" (
  "revision" TEXT NOT NULL,
  "business" TEXT NOT NULL,
  "owner" INTEGER NOT NULL,
  "details" TEXT NOT NULL,
  "keptAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ShopReceivingAccountVersion_pkey" PRIMARY KEY ("revision"),
  CONSTRAINT "ShopReceivingAccountVersion_business_fkey" FOREIGN KEY ("business") REFERENCES "BusinessProfile"("id") ON DELETE NO ACTION ON UPDATE NO ACTION
);
CREATE INDEX "ShopReceivingAccountVersion_business_idx" ON "ShopReceivingAccountVersion"("business");

-- Each time a business says it sent money back.
CREATE TABLE "OutsidePaymentRefund" (
  "id" TEXT NOT NULL,
  "paymentId" TEXT NOT NULL,
  "business" TEXT NOT NULL,
  "number" INTEGER NOT NULL,
  "amount" DECIMAL(20,2) NOT NULL,
  "method" VARCHAR(8),
  "sentOn" DATE,
  "reference" TEXT,
  "state" VARCHAR(10) NOT NULL DEFAULT 'SENT',
  "sentBy" INTEGER,
  "sentAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "answeredAt" TIMESTAMPTZ(3),
  CONSTRAINT "OutsidePaymentRefund_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "OutsidePaymentRefund_amount_check" CHECK ("amount" > 0),
  CONSTRAINT "OutsidePaymentRefund_method_check" CHECK ("method" IS NULL OR "method" IN ('MOMO','BANK','CASH')),
  CONSTRAINT "OutsidePaymentRefund_state_check" CHECK ("state" IN ('SENT','RECEIVED','MISSING')),
  CONSTRAINT "OutsidePaymentRefund_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "OutsidePayment"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "OutsidePaymentRefund_paymentId_number_key" ON "OutsidePaymentRefund"("paymentId", "number");
CREATE INDEX "OutsidePaymentRefund_business_sentAt_idx" ON "OutsidePaymentRefund"("business", "sentAt");

-- Money a business confirmed can go back too, not only money that came too late.
ALTER TABLE "OutsidePayment" DROP CONSTRAINT IF EXISTS "OutsidePayment_refund_check";
ALTER TABLE "OutsidePayment" ADD CONSTRAINT "OutsidePayment_refund_check" CHECK (
  ("status" <> 'REFUND' OR "refundState" IS NOT NULL)
  AND ("refundState" IS NULL OR ("status" IN ('CONFIRMED','REFUND') AND "refundState" IN ('OWED','SENT','RECEIVED') AND "refundAmount" > 0 AND "refundOwedAt" IS NOT NULL)));

ALTER TYPE "BizNotifType" ADD VALUE IF NOT EXISTS 'PAYMENT_TO_CHECK';

COMMIT;
