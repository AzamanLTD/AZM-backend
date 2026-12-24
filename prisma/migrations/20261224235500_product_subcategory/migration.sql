-- A product's own subcategory, and the subcategories people browse by.
-- Same DDL as infra/lib/subcategoryDdl.js; the rows come from
-- infra/lib/taxonomyRows.js. Additive: every existing product keeps NULL (its
-- section counts), every existing taxonomy row starts not offered, and nothing is
-- copied. Adding the columns rewrites no table.
SET lock_timeout = '5s';

BEGIN;

ALTER TABLE "BusinessProduct" ADD COLUMN IF NOT EXISTS "subcategory" VARCHAR(40);
-- Every row is NULL in it, so this is quick; it waits for no more than 5 seconds.
CREATE INDEX IF NOT EXISTS "BusinessProduct_subcategory_idx" ON "BusinessProduct"("subcategory");

ALTER TABLE "CatalogSectionTaxonomy" ADD COLUMN IF NOT EXISTS "parentId" VARCHAR(40);
ALTER TABLE "CatalogSectionTaxonomy" ADD COLUMN IF NOT EXISTS "icon" VARCHAR(60);
ALTER TABLE "CatalogSectionTaxonomy" ADD COLUMN IF NOT EXISTS "pictureUrl" VARCHAR(500);
ALTER TABLE "CatalogSectionTaxonomy" ADD COLUMN IF NOT EXISTS "isOffered" BOOLEAN NOT NULL DEFAULT false;

COMMIT;
