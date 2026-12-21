// infra/lib/storeRewardsApplyDdl.js
// =============================================================================
// Store rewards, phase C (14 Dec 2026): a voucher applied to an order at
// checkout. Four new nullable columns on "StoreRewardGrant" and two unique
// indexes. Additive only; each statement checks first, so running it again
// changes nothing. Nothing is backfilled and no existing column is touched.
//
// Same DDL as prisma/migrations/20261214180000_store_rewards_apply_at_checkout,
// rendered from the model in prisma/schema.prisma. It runs AFTER the phase A
// installer (it extends a table that installer creates). The test
// __tests__/storeRewards.apply.test.js keeps the three in step.
// =============================================================================
'use strict';

const STORE_REWARDS_APPLY_TABLE = 'StoreRewardGrant';

// The columns this step adds, in schema order.
const STORE_REWARDS_APPLY_COLUMNS = Object.freeze(['reservedOrderId', 'reservedAt', 'reservedDiscountGhs', 'reservationKey']);

const STORE_REWARDS_APPLY_DDL = Object.freeze([
    `ALTER TABLE "StoreRewardGrant" ADD COLUMN IF NOT EXISTS "reservedOrderId" TEXT`,
    `ALTER TABLE "StoreRewardGrant" ADD COLUMN IF NOT EXISTS "reservedAt" TIMESTAMP(3)`,
    `ALTER TABLE "StoreRewardGrant" ADD COLUMN IF NOT EXISTS "reservedDiscountGhs" DECIMAL(12,2)`,
    `ALTER TABLE "StoreRewardGrant" ADD COLUMN IF NOT EXISTS "reservationKey" VARCHAR(100)`,
    `CREATE UNIQUE INDEX IF NOT EXISTS "StoreRewardGrant_reservedOrderId_key" ON "StoreRewardGrant"("reservedOrderId")`,
    `CREATE UNIQUE INDEX IF NOT EXISTS "StoreRewardGrant_userId_reservationKey_key" ON "StoreRewardGrant"("userId", "reservationKey")`,
]);

const REQUIRED_INDEXES = Object.freeze([
    'StoreRewardGrant_reservedOrderId_key',
    'StoreRewardGrant_userId_reservationKey_key',
]);

module.exports = { REQUIRED_INDEXES, STORE_REWARDS_APPLY_DDL, STORE_REWARDS_APPLY_TABLE, STORE_REWARDS_APPLY_COLUMNS };
