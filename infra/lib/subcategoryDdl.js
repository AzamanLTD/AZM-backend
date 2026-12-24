// infra/lib/subcategoryDdl.js
// =============================================================================
// Subcategories to browse by (24 Dec 2026).
//
//   • BusinessProduct."subcategory": the thing's own subcategory, NULL = its
//     section's counts.
//   • CatalogSectionTaxonomy."parentId", "icon", "pictureUrl", "isOffered".
//
// Applied by infra/install-marketplace-discovery-overlay.js, which runs in the
// release chain and at every boot, BEFORE it writes the taxonomy rows (the
// client reads every declared column back). Each step asks the catalogue first,
// so on a converged database it takes no lock; one that does alter a table waits
// at most LOCK_TIMEOUT. Same DDL as prisma/migrations/20261224235500_product_subcategory
// (__tests__/product-subcategories.test.js holds the two together).
// =============================================================================
'use strict';

const { LOCK_TIMEOUT } = require('./walkInTabDdl');

const addColumn = (table, column, type) => `DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = '${table}' AND column_name = '${column}') THEN
      PERFORM set_config('lock_timeout', '${LOCK_TIMEOUT}', true);
      ALTER TABLE "${table}" ADD COLUMN IF NOT EXISTS "${column}" ${type};
    END IF;
  END $$;`;

const SUBCATEGORY_DDL = Object.freeze([
    addColumn('BusinessProduct', 'subcategory', 'VARCHAR(40)'),
    `DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_indexes
        WHERE schemaname = current_schema() AND indexname = 'BusinessProduct_subcategory_idx') THEN
      PERFORM set_config('lock_timeout', '${LOCK_TIMEOUT}', true);
      CREATE INDEX IF NOT EXISTS "BusinessProduct_subcategory_idx" ON "BusinessProduct"("subcategory");
    END IF;
  END $$;`,
    addColumn('CatalogSectionTaxonomy', 'parentId', 'VARCHAR(40)'),
    addColumn('CatalogSectionTaxonomy', 'icon', 'VARCHAR(60)'),
    addColumn('CatalogSectionTaxonomy', 'pictureUrl', 'VARCHAR(500)'),
    addColumn('CatalogSectionTaxonomy', 'isOffered', 'BOOLEAN NOT NULL DEFAULT false'),
]);

module.exports = { SUBCATEGORY_DDL };
