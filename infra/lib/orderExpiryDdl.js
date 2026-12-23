// infra/lib/orderExpiryDdl.js
// =============================================================================
// Order expiry (17 Dec 2026): two nullable columns on BusinessOrder and one new
// settings table. Additive only; each statement checks first, so running it
// again changes nothing. No existing row is touched.
//
// Same DDL as prisma/migrations/20261217100000_order_expiry_settings, rendered
// from the models in prisma/schema.prisma. __tests__/order-expiry.schema.test.js
// keeps the three in step.
// =============================================================================
'use strict';

const ORDER_EXPIRY_TABLES = Object.freeze(['OrderExpirySetting']);

const ORDER_EXPIRY_DDL = Object.freeze([
    `ALTER TABLE "BusinessOrder" ADD COLUMN IF NOT EXISTS "expiresAt" TIMESTAMP(3);`,
    `ALTER TABLE "BusinessOrder" ADD COLUMN IF NOT EXISTS "cancelReason" VARCHAR(40);`,
    `CREATE TABLE IF NOT EXISTS "OrderExpirySetting" (
    "id" TEXT NOT NULL,
    "windowKey" VARCHAR(60) NOT NULL,
    "scopeKey" VARCHAR(64) NOT NULL,
    "minutes" INTEGER NOT NULL,
    "updatedById" INTEGER,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OrderExpirySetting_pkey" PRIMARY KEY ("id")
);`,
    `CREATE UNIQUE INDEX IF NOT EXISTS "OrderExpirySetting_windowKey_scopeKey_key" ON "OrderExpirySetting"("windowKey", "scopeKey");`,
    `CREATE INDEX IF NOT EXISTS "OrderExpirySetting_scopeKey_idx" ON "OrderExpirySetting"("scopeKey");`,
]);

module.exports = { ORDER_EXPIRY_DDL, ORDER_EXPIRY_TABLES };
