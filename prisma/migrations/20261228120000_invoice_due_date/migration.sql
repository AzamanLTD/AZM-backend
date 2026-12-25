-- The day an invoice should be paid by. Empty on every invoice made before it,
-- and on any the shop gives no day. Additive only.
SET lock_timeout = '5s';

BEGIN;

ALTER TABLE "BusinessInvoice" ADD COLUMN "dueDate" DATE;

COMMIT;
