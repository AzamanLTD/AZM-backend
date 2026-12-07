-- Online order stock: release only before fulfilment; new products untracked.
--
-- 1. azaman_retail_release_stock gives held stock back only when an order is
--    cancelled or refunded before it was delivered (deliveredAt NULL, not
--    ending from DELIVERED or COMPLETED). A refund after delivery closes the
--    hold without restocking: the goods left the shop.
-- 2. BusinessProduct."stockQty" loses its DEFAULT 0. NULL means not tracked;
--    with the default every new product started tracked at zero and could not
--    be sold online. Existing rows are unchanged.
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

ALTER TABLE "BusinessProduct" ALTER COLUMN "stockQty" DROP DEFAULT;
