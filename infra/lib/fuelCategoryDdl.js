// infra/lib/fuelCategoryDdl.js
// =============================================================================
// Fuel: the fifth vertical (2026-12-13). Adds FUEL to the BusinessCategory enum.
//
// ALTER TYPE ... ADD VALUE cannot run inside a transaction block on older
// Postgres (before 12), and on any version the new value cannot be used until
// the statement has committed. So this is one plain statement with IF NOT
// EXISTS: nothing wraps it, a second run changes nothing, and it takes no lock
// on any table. It is a single autocommitted statement in
// infra/install-business-os-overlay.js, which is the same place the other enum
// values (ProfitSource EWA_FEE, ConversationType BUSINESS) are added.
//
// Same DDL as prisma/migrations/20261213090000_fuel_business_category.
// Existing rows are untouched; REAL_ESTATE and every other value stay valid.
// =============================================================================
'use strict';

const FUEL_CATEGORY_DDL = Object.freeze([
    `ALTER TYPE "BusinessCategory" ADD VALUE IF NOT EXISTS 'FUEL';`,
]);

module.exports = { FUEL_CATEGORY_DDL };
