-- Holding an item for a buyer, and money that has to go back. Additive only:
-- empty columns, and one more value allowed in a list of states.
SET lock_timeout = '5s';

BEGIN;

ALTER TABLE "BusinessOrder" ADD COLUMN "heldUntil" TIMESTAMPTZ(3);

ALTER TABLE "OutsidePayment"
  ADD COLUMN "refundState" VARCHAR(10),
  ADD COLUMN "refundAmount" DECIMAL(20,2),
  ADD COLUMN "refundReference" TEXT,
  ADD COLUMN "refundOwedAt" TIMESTAMPTZ(3),
  ADD COLUMN "refundSentAt" TIMESTAMPTZ(3),
  ADD COLUMN "refundReceivedAt" TIMESTAMPTZ(3);
ALTER TABLE "OutsidePayment" DROP CONSTRAINT "OutsidePayment_status_check";
ALTER TABLE "OutsidePayment" ADD CONSTRAINT "OutsidePayment_status_check" CHECK ("status" IN ('WAITING','PROBLEM','CONFIRMED','REFUND'));
ALTER TABLE "OutsidePayment" ADD CONSTRAINT "OutsidePayment_refund_check" CHECK (
  ("status" = 'REFUND') = ("refundState" IS NOT NULL)
  AND ("refundState" IS NULL OR ("refundState" IN ('OWED','SENT','RECEIVED') AND "refundAmount" > 0 AND "refundOwedAt" IS NOT NULL)));
CREATE INDEX "OutsidePayment_refundState_refundOwedAt_idx" ON "OutsidePayment"("refundState", "refundOwedAt");

COMMIT;
