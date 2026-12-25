-- Products as the people of a shop work on them.
--   * ProductSave: the key of a save, so the same save sent twice is one save.
--   * A SKU is unique inside one business, no longer across all of them. Every
--     SKU is unique across all now, so the new index always fits. It is there
--     before the old one goes, in the same transaction: no moment without a rule,
--     and nothing half done. infra/install-business-os-overlay.js no longer
--     makes the old one.
SET lock_timeout = '5s';

BEGIN;

CREATE UNIQUE INDEX "BusinessProduct_businessProfileId_sku_key" ON "BusinessProduct"("businessProfileId", "sku");
ALTER TABLE "BusinessProduct" DROP CONSTRAINT IF EXISTS "BusinessProduct_sku_key";
DROP INDEX IF EXISTS "BusinessProduct_sku_key";

CREATE TABLE "ProductSave" (
    "businessProfileId" TEXT NOT NULL,
    "key" VARCHAR(80) NOT NULL,
    "hash" CHAR(64) NOT NULL,
    "productId" TEXT NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ProductSave_pkey" PRIMARY KEY ("businessProfileId", "key"),
    CONSTRAINT "ProductSave_businessProfileId_fkey" FOREIGN KEY ("businessProfileId") REFERENCES "BusinessProfile"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

COMMIT;
