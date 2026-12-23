-- Online order stock: release only before fulfilment; stock tracking is per
-- product and starts off; the owner chooses what a sold-out product shows.
--
-- 1. azaman_retail_release_stock gives held stock back only when an order is
--    cancelled or refunded before it was delivered (deliveredAt NULL, not
--    ending from DELIVERED or COMPLETED). A refund after delivery closes the
--    hold without restocking: the goods left the shop.
-- 2. BusinessProduct."stockQty" loses its DEFAULT 0. NULL means not tracked;
--    with the default every product started tracked at zero and could not be
--    sold online. Owner decision 2026-12-07: existing products are not tracked
--    until the owner counts them, so a product still at 0 that no stock count
--    ever counted goes to NULL. Done once, together with dropping the default
--    (the installer keys the same update on the default still being there).
--    Positive counts, and zeros a stock count produced, are kept.
-- 3. BusinessProduct."outOfStockDisplay": SHOW_SOLD_OUT (default) keeps a
--    tracked product at zero on the public shelf flagged sold out; HIDE takes
--    it off the shelf until restocked.
--
-- Production applies the same DDL through
-- infra/install-retail-checkout-integrity.js (boot, infra/autoRelease.js).

CREATE OR REPLACE FUNCTION azaman_retail_release_stock()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.status IN ('CANCELLED', 'REFUNDED')
     AND OLD.status NOT IN ('CANCELLED', 'REFUNDED') THEN
    IF OLD."deliveredAt" IS NULL
       AND NEW."deliveredAt" IS NULL
       AND OLD.status NOT IN ('DELIVERED', 'COMPLETED') THEN
      WITH release_totals AS (
        SELECT "productId", SUM(quantity) AS quantity
        FROM "BusinessOrderItem"
        WHERE "orderId" = NEW.id
          AND "stockReserved" = TRUE
        GROUP BY "productId"
      )
      UPDATE "BusinessProduct" p
      SET "stockQty" = p."stockQty" + release_totals.quantity
      FROM release_totals
      WHERE p.id = release_totals."productId"
        AND p."stockQty" IS NOT NULL;
    END IF;

    UPDATE "BusinessOrderItem"
    SET "stockReserved" = FALSE
    WHERE "orderId" = NEW.id
      AND "stockReserved" = TRUE;
  END IF;

  RETURN NEW;
END;
$$;

UPDATE "BusinessProduct" p
SET "stockQty" = NULL
WHERE p."stockQty" = 0
  AND NOT EXISTS (
    SELECT 1 FROM "StockCountItem" i
    WHERE i."productId" = p.id
      AND i."countedQty" IS NOT NULL
  );

ALTER TABLE "BusinessProduct" ALTER COLUMN "stockQty" DROP DEFAULT;

ALTER TABLE "BusinessProduct"
  ADD COLUMN "outOfStockDisplay" VARCHAR(16) NOT NULL DEFAULT 'SHOW_SOLD_OUT';

ALTER TABLE "BusinessProduct"
  ADD CONSTRAINT "BusinessProduct_outOfStockDisplay_check"
  CHECK ("outOfStockDisplay" IN ('SHOW_SOLD_OUT', 'HIDE'));
