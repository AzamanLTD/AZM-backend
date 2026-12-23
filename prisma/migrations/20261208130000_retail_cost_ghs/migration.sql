-- Retail cost prices in cedis (2026-12-08). Same DDL as
-- infra/lib/retailCostGhsDdl.js (applied by infra/install-business-os-overlay.js
-- in the release chain and at boot).

-- AlterTable
ALTER TABLE "BusinessProduct" ADD COLUMN "costPriceGhs" DECIMAL(20,2);
ALTER TABLE "BusinessProduct" ADD CONSTRAINT "ck_businessproduct_cost_ghs" CHECK ("costPriceGhs" IS NULL OR "costPriceGhs" >= 0);

-- AlterTable
ALTER TABLE "PurchaseOrder" ADD COLUMN "totalCostGhs" DECIMAL(20,2);
ALTER TABLE "PurchaseOrder" ADD CONSTRAINT "ck_purchaseorder_total_ghs" CHECK ("totalCostGhs" IS NULL OR "totalCostGhs" >= 0);

-- AlterTable
ALTER TABLE "PurchaseOrderItem" ADD COLUMN "unitCostGhs" DECIMAL(20,2),
ADD COLUMN "lineTotalGhs" DECIMAL(20,2);
ALTER TABLE "PurchaseOrderItem" ADD CONSTRAINT "ck_purchaseorderitem_cost_ghs" CHECK (
    ("unitCostGhs" IS NULL AND "lineTotalGhs" IS NULL)
    OR ("unitCostGhs" IS NOT NULL AND "lineTotalGhs" IS NOT NULL
        AND COALESCE("unitCostGhs", 0) >= 0 AND COALESCE("lineTotalGhs", 0) >= 0));
