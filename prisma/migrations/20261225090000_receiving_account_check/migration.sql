-- New details for a business's receiving account wait here until Azaman
-- approves them; the approved ones stay in use meanwhile. Additive only: three
-- empty columns, no default, nothing rewritten.
SET lock_timeout = '5s';

BEGIN;

ALTER TABLE "ShopReceivingAccount"
  ADD COLUMN "pendingRevision" TEXT,
  ADD COLUMN "pendingDetails" TEXT,
  ADD COLUMN "pendingAt" TIMESTAMPTZ(3);

COMMIT;
