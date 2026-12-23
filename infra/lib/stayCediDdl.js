// infra/lib/stayCediDdl.js
// =============================================================================
// Hotel stays in cedis (2026-12-08).
//
// A hotel sets its nightly rates in cedis; a stay with a cedi price for every
// night is quoted, booked and paid in cedis (the guest's cedi wallet into a
// GHS booking escrow). This adds:
//
//   • HotelRoom."basePriceGhs" / "weekendPriceGhs" DECIMAL(20,2), nullable:
//     the hotel's cedi rates. NULL is "no cedi price", never 0 (CHECK > 0).
//   • HotelRateOverride."priceGhs" DECIMAL(20,2), nullable (CHECK > 0), and
//     "priceUsdc" made nullable, so a night can be priced in cedis only. An
//     override still needs one of the two (CHECK).
//   • Reservation."currency" VARCHAR(8), "amountGhs" and "penaltyAmountGhs"
//     DECIMAL(20,2), nullable: a stay priced in cedis says so (currency
//     'GHS' with its cedi price; CHECK). "depositGhs" DECIMAL(20,2), nullable
//     (CHECK > 0): a deposit the front desk took in cedis.
//
// Applied by infra/install-business-os-overlay.js, which runs in the release
// chain AND at every boot. Each step reads the catalogue first, so on a
// converged database these statements take no lock on HotelRoom,
// HotelRateOverride or Reservation; a step that does alter one waits at most
// LOCK_TIMEOUT. Names match what `prisma db push` gives the same schema. Same
// DDL as prisma/migrations/20261208090000_stay_cedi_rates.
// =============================================================================
'use strict';

const { LOCK_TIMEOUT } = require('./walkInTabDdl');

const LIMIT_LOCK_WAIT = `PERFORM set_config('lock_timeout', '${LOCK_TIMEOUT}', true);`;

const columnMissing = (table, column) => `NOT EXISTS (SELECT 1 FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = '${table}' AND column_name = '${column}')`;

const columnNotNull = (table, column) => `EXISTS (SELECT 1 FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = '${table}' AND column_name = '${column}'
          AND is_nullable = 'NO')`;

const constraintMissing = (table, name) => `NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint c
        JOIN pg_catalog.pg_class t ON t.oid = c.conrelid
        JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
        WHERE n.nspname = current_schema() AND t.relname = '${table}' AND c.conname = '${name}')`;

const addColumn = (table, column, type) => `DO $$ BEGIN
    IF ${columnMissing(table, column)} THEN
      ${LIMIT_LOCK_WAIT}
      ALTER TABLE "${table}" ADD COLUMN "${column}" ${type};
    END IF;
  END $$;`;

const addCheck = (table, name, definition) => `DO $$ BEGIN
    IF ${constraintMissing(table, name)} THEN
      ${LIMIT_LOCK_WAIT}
      ALTER TABLE "${table}" ADD CONSTRAINT "${name}" ${definition};
    END IF;
  END $$;`;

const STAY_CEDI_DDL = Object.freeze([
    addColumn('HotelRoom', 'basePriceGhs', 'DECIMAL(20,2)'),
    addColumn('HotelRoom', 'weekendPriceGhs', 'DECIMAL(20,2)'),
    addCheck('HotelRoom', 'ck_hotelroom_ghs_rates', `CHECK (
        ("basePriceGhs" IS NULL OR "basePriceGhs" > 0)
        AND ("weekendPriceGhs" IS NULL OR "weekendPriceGhs" > 0))`),

    addColumn('HotelRateOverride', 'priceGhs', 'DECIMAL(20,2)'),
    `DO $$ BEGIN
    IF ${columnNotNull('HotelRateOverride', 'priceUsdc')} THEN
      ${LIMIT_LOCK_WAIT}
      ALTER TABLE "HotelRateOverride" ALTER COLUMN "priceUsdc" DROP NOT NULL;
    END IF;
  END $$;`,
    addCheck('HotelRateOverride', 'ck_hotelrateoverride_price', `CHECK (
        ("priceGhs" IS NULL OR "priceGhs" > 0)
        AND ("priceGhs" IS NOT NULL OR "priceUsdc" IS NOT NULL))`),

    addColumn('Reservation', 'currency', 'VARCHAR(8)'),
    addColumn('Reservation', 'amountGhs', 'DECIMAL(20,2)'),
    addColumn('Reservation', 'penaltyAmountGhs', 'DECIMAL(20,2)'),
    addColumn('Reservation', 'depositGhs', 'DECIMAL(20,2)'),
    addCheck('Reservation', 'ck_reservation_currency', `CHECK (
        ("currency" IS NULL AND "amountGhs" IS NULL)
        OR (COALESCE("currency", '') = 'GHS' AND "amountGhs" IS NOT NULL AND COALESCE("amountGhs", 0) > 0))`),
    addCheck('Reservation', 'ck_reservation_deposit_ghs', 'CHECK ("depositGhs" IS NULL OR "depositGhs" > 0)'),
]);

module.exports = { STAY_CEDI_DDL };
