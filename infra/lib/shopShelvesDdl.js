// infra/lib/shopShelvesDdl.js
// =============================================================================
// Shop shelves (2026-12-08).
//
// The store page shows one shelf per catalogue section in the merchant's
// order (CatalogSection.displayOrder, already present). This adds:
//
//   • CatalogSection."isFeatured" BOOLEAN NOT NULL DEFAULT false: the shop's
//     featured shelf, shown first. At most one per business; the route
//     (services/shopShelvesService.featureSection) clears the others in the
//     same transaction. Every existing section starts not featured.
//
// Applied by infra/install-business-os-overlay.js, which runs in the release
// chain AND at every boot (src/boot/businessOS.js). As in tableScanDdl.js the
// step reads the catalogue first and changes only what is missing, so on a
// converged database it takes no lock; when it does alter the table it waits
// at most LOCK_TIMEOUT for its lock. NOT NULL DEFAULT false is one statement
// that PostgreSQL 11+ applies without rewriting the table. The name matches
// what `prisma db push` gives the same schema, so the two paths converge.
//
// Same DDL as prisma/migrations/20261208150000_shop_featured_shelf.
// =============================================================================
'use strict';

const { LOCK_TIMEOUT } = require('./walkInTabDdl');

const LIMIT_LOCK_WAIT = `PERFORM set_config('lock_timeout', '${LOCK_TIMEOUT}', true);`;

const SHOP_SHELVES_DDL = Object.freeze([
    `DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = 'CatalogSection' AND column_name = 'isFeatured') THEN
      ${LIMIT_LOCK_WAIT}
      ALTER TABLE "CatalogSection" ADD COLUMN "isFeatured" BOOLEAN NOT NULL DEFAULT false;
    END IF;
  END $$;`,
]);

module.exports = { SHOP_SHELVES_DDL };
