-- Offers in cedis (services/promotionService).
--   * amountOffGhs  a FLAT offer's amount in cedis. Such a row keeps 0 in the
--     older discountValue (USDC, NOT NULL), which takes nothing off anywhere.
--   * minSpendGhs   the lowest order, in cedis.
--   * offersApplied on an order: which price offers took how much off,
--     [{ promotionId, name, discountGhs }]. NULL when none did.
-- Added only: no row is changed, and older code reads none of them.
SET lock_timeout = '5s';

BEGIN;

ALTER TABLE "BusinessPromotion"
    ADD COLUMN "amountOffGhs" DECIMAL(12, 2),
    ADD COLUMN "minSpendGhs" DECIMAL(12, 2),
    ADD CONSTRAINT "BusinessPromotion_amounts_ghs_check"
        CHECK (("amountOffGhs" IS NULL OR "amountOffGhs" > 0) AND ("minSpendGhs" IS NULL OR "minSpendGhs" > 0));

ALTER TABLE "BusinessOrder" ADD COLUMN "offersApplied" JSONB;

COMMIT;
