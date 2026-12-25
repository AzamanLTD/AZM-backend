-- Stock for each size of one product (services/sizeStock.js). Additive: every
-- product starts not counted by size (NULL), and for those the two stock triggers
-- do exactly what they did.
--   * BusinessProduct."sizeStock": how many are left of each choice of one option
--     group. A CHECK keeps "stockQty" the sum of them.
--   * The reservation trigger takes from the size the line was bought in, and the
--     release trigger gives it back to that size, once.
-- The statements are those of infra/lib/sizeStockDdl.js, which every boot runs
-- again (infra/install-retail-checkout-integrity.js).
SET lock_timeout = '5s';

BEGIN;

ALTER TABLE "BusinessProduct" ADD COLUMN IF NOT EXISTS "sizeStock" JSONB;

CREATE OR REPLACE FUNCTION azaman_size_stock_fits(sizes JSONB, total INTEGER)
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
$$;

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'BusinessProduct_sizeStock_check'
       AND conrelid = to_regclass('"BusinessProduct"')
  ) THEN
    ALTER TABLE "BusinessProduct" ADD CONSTRAINT "BusinessProduct_sizeStock_check"
      CHECK (azaman_size_stock_fits("sizeStock", "stockQty"));
  END IF;
END $$;

CREATE OR REPLACE FUNCTION azaman_retail_reserve_stock()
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
$$;

CREATE OR REPLACE FUNCTION azaman_retail_release_stock()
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
$$;

COMMIT;
