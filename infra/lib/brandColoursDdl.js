// infra/lib/brandColoursDdl.js
// =============================================================================
// Brand colours (14 Dec 2026): the Studio brand kit saves two colours on the
// business profile, BusinessProfile."brandAccentColor" and
// "brandNeutralColor", each a six-digit hex such as "#1E6FD9" (VARCHAR(7)).
//
// Both are nullable with no default: null means the owner never chose one, and
// nothing substitutes a colour. Adding a nullable column with no default does
// not rewrite the table and touches no row. Each step reads the catalogue
// first, so on a converged database nothing here takes a lock; a step that
// does alter the table waits at most LOCK_TIMEOUT and then fails the installer
// instead of queueing behind a long transaction. Names and types match what
// `prisma db push` renders for the same schema.
//
// Applied by infra/install-business-os-overlay.js. Same DDL as
// prisma/migrations/20261214100000_brand_colours.
//
// ORDER: the column must exist before the code that selects it is deployed
// (the Prisma client names every column of BusinessProfile in an unrestricted
// read). The release chain runs this installer before the new code starts.
// =============================================================================
'use strict';

const { LOCK_TIMEOUT } = require('./walkInTabDdl');

const LIMIT_LOCK_WAIT = `PERFORM set_config('lock_timeout', '${LOCK_TIMEOUT}', true);`;

const columnMissing = (table, column) => `NOT EXISTS (SELECT 1 FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = '${table}' AND column_name = '${column}')`;

const addColumn = (column) => `DO $$ BEGIN
    IF ${columnMissing('BusinessProfile', column)} THEN
      ${LIMIT_LOCK_WAIT}
      ALTER TABLE "BusinessProfile" ADD COLUMN "${column}" VARCHAR(7);
    END IF;
  END $$;`;

const BRAND_COLOURS_DDL = Object.freeze([
    addColumn('brandAccentColor'),
    addColumn('brandNeutralColor'),
]);

module.exports = { BRAND_COLOURS_DDL };
