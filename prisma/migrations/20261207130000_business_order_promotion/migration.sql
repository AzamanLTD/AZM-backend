-- Storefront promotions: the promotion applied to a checkout order.
--
-- promotionId    the BusinessPromotion applied (plain column, no foreign key:
--                promotions are soft-deleted, never removed)
-- promotionCode  the code the customer used; NULL for an automatic promotion
-- discountAmount the discount taken off, in the order's own currency;
--                "amountUsdc" is already net of it
--
-- All additive and nullable; existing orders are unaffected. The index
-- serves the per-customer promotion limit count.
--
-- Production applies the same DDL through infra/install-business-os-overlay.js
-- (ADD COLUMN IF NOT EXISTS / CREATE INDEX IF NOT EXISTS).

ALTER TABLE "BusinessOrder" ADD COLUMN "promotionId" TEXT;
ALTER TABLE "BusinessOrder" ADD COLUMN "promotionCode" VARCHAR(50);
ALTER TABLE "BusinessOrder" ADD COLUMN "discountAmount" DECIMAL(20,8);

CREATE INDEX "BusinessOrder_promotionId_customerId_idx" ON "BusinessOrder"("promotionId", "customerId");
