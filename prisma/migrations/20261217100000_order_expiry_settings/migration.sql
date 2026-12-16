-- Order expiry windows (17 Dec 2026). Additive and idempotent; no data change.
-- OWNER: apply last, together with the other prepared migrations (npm run release
-- runs infra/install-order-expiry-overlay.js, which carries these same statements).
ALTER TABLE "BusinessOrder" ADD COLUMN IF NOT EXISTS "expiresAt" TIMESTAMP(3);
ALTER TABLE "BusinessOrder" ADD COLUMN IF NOT EXISTS "cancelReason" VARCHAR(40);
CREATE TABLE IF NOT EXISTS "OrderExpirySetting" (
    "id" TEXT NOT NULL,
    "windowKey" VARCHAR(60) NOT NULL,
    "scopeKey" VARCHAR(64) NOT NULL,
    "minutes" INTEGER NOT NULL,
    "updatedById" INTEGER,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OrderExpirySetting_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "OrderExpirySetting_windowKey_scopeKey_key" ON "OrderExpirySetting"("windowKey", "scopeKey");
CREATE INDEX IF NOT EXISTS "OrderExpirySetting_scopeKey_idx" ON "OrderExpirySetting"("scopeKey");
