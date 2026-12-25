-- Every entry about a bill carries a fingerprint of itself and of the entry
-- before it, so a changed, removed or slipped-in entry can be noticed. Written by
-- the database, so no writer can forget it. Entries made before this keep empty
-- columns and are not altered: a bill's chain starts with its next entry.
SET lock_timeout = '5s';

BEGIN;

ALTER TABLE "ShopPaymentActivity"
  ADD COLUMN "chain" TEXT,
  ADD COLUMN "place" INTEGER,
  ADD COLUMN "prevHash" VARCHAR(64),
  ADD COLUMN "hash" VARCHAR(64);
CREATE UNIQUE INDEX "ShopPaymentActivity_chain_place_key" ON "ShopPaymentActivity"("chain", "place");

-- The same words for writing and for checking.
CREATE OR REPLACE FUNCTION azm_payment_entry_hash(e "ShopPaymentActivity") RETURNS TEXT
LANGUAGE sql STABLE AS $$
  SELECT encode(sha256(convert_to(jsonb_build_array(
    e."chain", e."place", e."prevHash", e.business, e.actor, e.outlet, e."orderId", e."billKind", e."billId", e.employee, e.action, e.revision,
    e.amount::text, e.reason, to_char(e.created AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS')
  )::text, 'UTF8')), 'hex')
$$;

CREATE OR REPLACE FUNCTION azm_payment_entry_chain() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE last RECORD;
BEGIN
  IF NEW."billId" IS NULL AND NEW."orderId" IS NOT NULL THEN
    NEW."billKind" := 'ORDER';
    NEW."billId" := NEW."orderId";
  END IF;
  NEW."chain" := CASE WHEN NEW."billId" IS NULL THEN 'BUSINESS:' || NEW.business ELSE NEW."billKind" || ':' || NEW."billId" END;
  -- One entry of a chain at a time, to the end of the transaction.
  PERFORM pg_advisory_xact_lock(hashtext('payment-entry'), hashtext(NEW."chain"));
  SELECT "place", "hash" INTO last FROM "ShopPaymentActivity" WHERE "chain" = NEW."chain" ORDER BY "place" DESC LIMIT 1;
  NEW."place" := COALESCE(last."place", 0) + 1;
  NEW."prevHash" := last."hash";
  NEW."hash" := azm_payment_entry_hash(NEW);
  RETURN NEW;
END;
$$;
CREATE OR REPLACE TRIGGER azm_payment_entry_chain BEFORE INSERT ON "ShopPaymentActivity"
  FOR EACH ROW EXECUTE FUNCTION azm_payment_entry_chain();

CREATE OR REPLACE FUNCTION azm_payment_entry_keep() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'PAYMENT_HISTORY_IS_KEPT: entries are only added' USING ERRCODE = 'P0001';
END;
$$;
CREATE OR REPLACE TRIGGER azm_payment_entry_keep BEFORE UPDATE OR DELETE ON "ShopPaymentActivity"
  FOR EACH ROW EXECUTE FUNCTION azm_payment_entry_keep();

COMMIT;
