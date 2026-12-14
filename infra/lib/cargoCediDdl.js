// infra/lib/cargoCediDdl.js
// =============================================================================
// Ride: parcel prices in cedis (2026-12-14).
//
//   • CargoParcel."priceGhs" DECIMAL(20,2), nullable: the parcel's price in
//     cedis, authoritative. NULL on a parcel entered before cedi prices, whose
//     priceUsdc stays its only figure (the portal shows a dash for it).
//   • CargoParcel."priceUsdc" becomes nullable: a parcel priced only in cedis
//     has no USDC price, and the column must not be made to say 0.
//
// Applied by infra/install-business-os-overlay.js, which runs in the release
// chain AND at every boot. As in transitCediDdl.js, each step reads the
// catalogue first and changes only what is missing, so on a converged database
// these statements take no lock; a step that does alter the table waits at
// most LOCK_TIMEOUT. A nullable column with no default is added without
// rewriting the table, and dropping NOT NULL rewrites nothing.
//
// Same DDL as prisma/migrations/20261214120000_cargo_parcel_price_ghs.
// =============================================================================
'use strict';

const { LOCK_TIMEOUT } = require('./walkInTabDdl');

const LIMIT_LOCK_WAIT = `PERFORM set_config('lock_timeout', '${LOCK_TIMEOUT}', true);`;

const columnMissing = (table, column) => `NOT EXISTS (SELECT 1 FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = '${table}' AND column_name = '${column}')`;

const columnNotNull = (table, column) => `EXISTS (SELECT 1 FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = '${table}' AND column_name = '${column}'
          AND is_nullable = 'NO')`;

const CARGO_CEDI_DDL = Object.freeze([
    `DO $$ BEGIN
    IF ${columnMissing('CargoParcel', 'priceGhs')} THEN
      ${LIMIT_LOCK_WAIT}
      ALTER TABLE "CargoParcel" ADD COLUMN "priceGhs" DECIMAL(20,2);
    END IF;
    IF ${columnNotNull('CargoParcel', 'priceUsdc')} THEN
      ${LIMIT_LOCK_WAIT}
      ALTER TABLE "CargoParcel" ALTER COLUMN "priceUsdc" DROP NOT NULL;
    END IF;
  END $$;`,
]);

module.exports = { CARGO_CEDI_DDL };
