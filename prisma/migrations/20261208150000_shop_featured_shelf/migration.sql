-- Shop shelves: the featured shelf (CatalogSection.isFeatured).
-- Same DDL as infra/lib/shopShelvesDdl.js. NOT NULL DEFAULT false is added
-- without rewriting the table (PostgreSQL 11+); every section starts
-- not featured.
ALTER TABLE "CatalogSection" ADD COLUMN IF NOT EXISTS "isFeatured" BOOLEAN NOT NULL DEFAULT false;
