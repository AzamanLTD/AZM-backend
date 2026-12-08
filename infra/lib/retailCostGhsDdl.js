// infra/lib/retailCostGhsDdl.js
// =============================================================================
// Retail cost prices in cedis (2026-12-08).
//
// Money is cedi first and a merchant never sees USDC. A product's cost price
// and a purchase order's costs were USDC columns; this adds their cedi
// counterparts, nullable, beside them (the USDC columns stay for rows written
// before, and are no longer written by the cedi path):
//
//   • BusinessProduct."costPriceGhs" DECIMAL(20,2): what one unit costs the
//     business, exact pesewas. NULL = no cedi cost yet. CHECK >= 0.
//   • PurchaseOrderItem."unitCostGhs" / "lineTotalGhs" DECIMAL(20,2): a cedi
//     line, unitCostGhs x quantity. Both set or both NULL; each >= 0 (CHECK).
//   • PurchaseOrder."totalCostGhs" DECIMAL(20,2): the sum of a cedi order's
//     lines. NULL on an older USDC order. CHECK >= 0.
//
// Applied by infra/install-business-os-overlay.js, which runs in the release
// chain AND at every boot. Each step reads the catalogue first, so on a
// converged database these statements take no lock on BusinessProduct,
// PurchaseOrder or PurchaseOrderItem; a step that does alter one waits at most
// LOCK_TIMEOUT. Names match what `prisma db push` gives the same schema. Same
// DDL as prisma/migrations/20261208130000_retail_cost_ghs.
// =============================================================================
'use strict';

const { LOCK_TIMEOUT } = require('./walkInTabDdl');

const LIMIT_LOCK_WAIT = `PERFORM set_config('lock_timeout', '${LOCK_TIMEOUT}', true);`;

const columnMissing = (table, column) => `NOT EXISTS (SELECT 1 FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = '${table}' AND column_name = '${column}')`;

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

const RETAIL_COST_GHS_DDL = Object.freeze([
    addColumn('BusinessProduct', 'costPriceGhs', 'DECIMAL(20,2)'),
    addCheck('BusinessProduct', 'ck_businessproduct_cost_ghs',
        'CHECK ("costPriceGhs" IS NULL OR "costPriceGhs" >= 0)'),

    addColumn('PurchaseOrder', 'totalCostGhs', 'DECIMAL(20,2)'),
    addCheck('PurchaseOrder', 'ck_purchaseorder_total_ghs',
        'CHECK ("totalCostGhs" IS NULL OR "totalCostGhs" >= 0)'),

    addColumn('PurchaseOrderItem', 'unitCostGhs', 'DECIMAL(20,2)'),
    addColumn('PurchaseOrderItem', 'lineTotalGhs', 'DECIMAL(20,2)'),
    addCheck('PurchaseOrderItem', 'ck_purchaseorderitem_cost_ghs', `CHECK (
        ("unitCostGhs" IS NULL AND "lineTotalGhs" IS NULL)
        OR ("unitCostGhs" IS NOT NULL AND "lineTotalGhs" IS NOT NULL
            AND COALESCE("unitCostGhs", 0) >= 0 AND COALESCE("lineTotalGhs", 0) >= 0))`),
]);

module.exports = { RETAIL_COST_GHS_DDL };
