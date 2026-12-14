-- Store rewards, phase C (14 Dec 2026): apply a voucher to an order at checkout.
-- Design note: AZM-Planning/design-notes/2026-12-14_store-rewards.md
--
-- ADDITIVE ONLY: four new NULLABLE columns on "StoreRewardGrant" and two unique
-- indexes (NULLs never collide, so every existing row is unaffected). Nothing
-- is dropped, renamed, rewritten or backfilled. Safe to run twice (every
-- statement checks first). The same DDL is in infra/lib/storeRewardsApplyDdl.js,
-- run by infra/install-store-rewards-apply-overlay.js.
-- It needs 20261214140000_store_rewards to be applied first (that migration
-- creates "StoreRewardGrant"). The owner applies this BEFORE deploying the code
-- that reads the columns. Until it is applied the wallet, till, revoke, expiry job and quote
-- reads of "StoreRewardGrant" fail (they select or filter on the new columns), so the order
-- is: apply this migration, then deploy.

ALTER TABLE "StoreRewardGrant" ADD COLUMN IF NOT EXISTS "reservedOrderId" TEXT;

ALTER TABLE "StoreRewardGrant" ADD COLUMN IF NOT EXISTS "reservedAt" TIMESTAMP(3);

ALTER TABLE "StoreRewardGrant" ADD COLUMN IF NOT EXISTS "reservedDiscountGhs" DECIMAL(12,2);

ALTER TABLE "StoreRewardGrant" ADD COLUMN IF NOT EXISTS "reservationKey" VARCHAR(100);

CREATE UNIQUE INDEX IF NOT EXISTS "StoreRewardGrant_reservedOrderId_key" ON "StoreRewardGrant"("reservedOrderId");

CREATE UNIQUE INDEX IF NOT EXISTS "StoreRewardGrant_userId_reservationKey_key" ON "StoreRewardGrant"("userId", "reservationKey");
