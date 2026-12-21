-- How many single units one ordered pack holds. NULL means the line's quantity
-- is single units, which is what every existing line means, so nothing is
-- backfilled. Apply this before deploying a server that reads the column.
-- The change takes a short lock on "PurchaseOrderItem"; if it is not free
-- within five seconds the migration stops and can be run again.
SET lock_timeout = '5s';

ALTER TABLE "PurchaseOrderItem"
  ADD COLUMN "unitsPerPack" INTEGER,
  ADD CONSTRAINT "ck_purchaseorderitem_units_per_pack"
    CHECK ("unitsPerPack" IS NULL OR "unitsPerPack" >= 2);
