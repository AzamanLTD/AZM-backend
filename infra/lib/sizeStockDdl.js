'use strict';

// Stock for each size (services/sizeStock.js), and the two stock triggers that
// know about it. The same statements as prisma/migrations/20261226102000_size_stock:
// the migration adds them on release, infra/install-retail-checkout-integrity runs
// them at every boot, and __tests__/size-stock.pg.test.js compares the two. So
// whichever runs last, nothing older comes back.

// NULL: not counted by size. Otherwise { "group": "Size", "left": { "S": 3, "M": 0 } }.
const SIZE_STOCK_COLUMN = 'ALTER TABLE "BusinessProduct" ADD COLUMN IF NOT EXISTS "sizeStock" JSONB';

// The product's own figure is the sum of its sizes, none of them below zero.
const SIZE_STOCK_FITS_FUNCTION = `CREATE OR REPLACE FUNCTION azaman_size_stock_fits(sizes JSONB, total INTEGER)
RETURNS BOOLEAN
LANGUAGE plpgsql IMMUTABLE
AS $$
DECLARE one RECORD; added INTEGER := 0;
BEGIN
  IF sizes IS NULL THEN RETURN TRUE; END IF;
  IF total IS NULL OR COALESCE(sizes->>'group', '') = '' OR jsonb_typeof(sizes->'left') IS DISTINCT FROM 'object' THEN RETURN FALSE; END IF;
  FOR one IN SELECT value FROM jsonb_each_text(sizes->'left') LOOP
    IF one.value IS NULL OR one.value !~ '^[0-9]{1,7}$' THEN RETURN FALSE; END IF;
    added := added + one.value::INTEGER;
  END LOOP;
  RETURN added = total;
END;
$$`;

const SIZE_STOCK_CHECK = `DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'BusinessProduct_sizeStock_check'
       AND conrelid = to_regclass('"BusinessProduct"')
  ) THEN
    ALTER TABLE "BusinessProduct" ADD CONSTRAINT "BusinessProduct_sizeStock_check"
      CHECK (azaman_size_stock_fits("sizeStock", "stockQty"));
  END IF;
END $$`;

// An order line of a product counted by size takes from the size it was bought in.
const RESERVE_FUNCTION = `CREATE OR REPLACE FUNCTION azaman_retail_reserve_stock()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE tracked_stock INTEGER; sizes JSONB; chosen TEXT; size_left INTEGER; parent_status TEXT;
BEGIN
  SELECT "status" INTO parent_status FROM "BusinessOrder" WHERE id = NEW."orderId";
  IF parent_status IS DISTINCT FROM 'AWAITING_PAYMENT' THEN NEW."stockReserved" := FALSE; RETURN NEW; END IF;
  SELECT "stockQty", "sizeStock" INTO tracked_stock, sizes FROM "BusinessProduct" WHERE id = NEW."productId" FOR UPDATE;
  IF tracked_stock IS NULL THEN NEW."stockReserved" := FALSE; RETURN NEW; END IF;
  IF sizes IS NOT NULL THEN
    chosen := NEW.variants->>(sizes->>'group');
    size_left := (sizes->'left'->>chosen)::INTEGER;
    IF size_left IS NULL THEN RAISE EXCEPTION 'STOCK_SIZE_REQUIRED:%', NEW."productId" USING ERRCODE = 'P0001'; END IF;
    IF size_left < NEW.quantity THEN RAISE EXCEPTION 'INSUFFICIENT_STOCK:%:%', NEW."productId", size_left USING ERRCODE = 'P0001'; END IF;
    NEW."stockReserved" := TRUE; UPDATE "BusinessProduct" SET "stockQty" = "stockQty" - NEW.quantity,
      "sizeStock" = jsonb_set("sizeStock", ARRAY['left', chosen], to_jsonb(size_left - NEW.quantity)) WHERE id = NEW."productId";
    RETURN NEW;
  END IF;
  IF tracked_stock < NEW.quantity THEN RAISE EXCEPTION 'INSUFFICIENT_STOCK:%:%', NEW."productId", tracked_stock USING ERRCODE = 'P0001'; END IF;
  NEW."stockReserved" := TRUE; UPDATE "BusinessProduct" SET "stockQty" = "stockQty" - NEW.quantity WHERE id = NEW."productId";
  RETURN NEW;
END;
$$`;

// The products are locked first, in id order, so whether one is counted by size
// cannot change between the two updates. A size that is no longer sold cannot be
// given back to: that never stops an order from being cancelled.
const RELEASE_FUNCTION = `CREATE OR REPLACE FUNCTION azaman_retail_release_stock()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE line RECORD;
BEGIN
  IF NEW.status IN ('CANCELLED', 'REFUNDED') AND OLD.status NOT IN ('CANCELLED', 'REFUNDED') THEN
    IF OLD."deliveredAt" IS NULL AND NEW."deliveredAt" IS NULL AND OLD.status NOT IN ('DELIVERED', 'COMPLETED') THEN
      PERFORM 1 FROM "BusinessProduct"
       WHERE id IN (SELECT "productId" FROM "BusinessOrderItem" WHERE "orderId" = NEW.id AND "stockReserved" = TRUE)
       ORDER BY id FOR NO KEY UPDATE;
      WITH release_totals AS (
        SELECT "productId", SUM(quantity) AS quantity
        FROM "BusinessOrderItem"
        WHERE "orderId" = NEW.id AND "stockReserved" = TRUE
        GROUP BY "productId"
      ) UPDATE "BusinessProduct" p SET "stockQty" = p."stockQty" + release_totals.quantity
      FROM release_totals WHERE p.id = release_totals."productId" AND p."stockQty" IS NOT NULL AND p."sizeStock" IS NULL;
      FOR line IN
        SELECT i."productId", i.variants->>(p."sizeStock"->>'group') AS size, SUM(i.quantity)::INTEGER AS units
        FROM "BusinessOrderItem" i JOIN "BusinessProduct" p ON p.id = i."productId"
        WHERE i."orderId" = NEW.id AND i."stockReserved" = TRUE AND p."sizeStock" IS NOT NULL
        GROUP BY 1, 2
      LOOP UPDATE "BusinessProduct" SET "stockQty" = "stockQty" + line.units,
          "sizeStock" = jsonb_set("sizeStock", ARRAY['left', line.size], to_jsonb(("sizeStock"->'left'->>line.size)::INTEGER + line.units))
        WHERE id = line."productId" AND "sizeStock"->'left'->>line.size IS NOT NULL;
      END LOOP;
    END IF; UPDATE "BusinessOrderItem" SET "stockReserved" = FALSE WHERE "orderId" = NEW.id AND "stockReserved" = TRUE;
  END IF;
  RETURN NEW;
END;
$$`;

module.exports = { SIZE_STOCK_COLUMN, SIZE_STOCK_FITS_FUNCTION, SIZE_STOCK_CHECK, RESERVE_FUNCTION, RELEASE_FUNCTION };
