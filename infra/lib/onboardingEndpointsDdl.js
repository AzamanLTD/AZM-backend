// infra/lib/onboardingEndpointsDdl.js
// =============================================================================
// Onboarding endpoints (14 Dec 2026). See the notes in prisma/schema.prisma.
//
//   • User: "howHeard" VARCHAR(24), "howHeardDetail" VARCHAR(80),
//     "onboardingInterests" JSONB, "referredByUserId" INTEGER,
//     "referralAppliedAt" TIMESTAMP(3). All nullable, no default.
//   • GlobalSettings."referralApplyWindowDays" INTEGER NOT NULL DEFAULT 7.
//   • table "HandleHold" (plain columns, no foreign keys) with its indexes.
//
// Applied by infra/install-business-os-overlay.js. Each step reads the
// catalogue (or uses IF NOT EXISTS) first, so on a converged database nothing
// here takes a lock; a step that does alter a table waits at most LOCK_TIMEOUT
// and then fails instead of queueing behind a long transaction. A nullable
// column with no default, and a column with a constant default, are added
// without rewriting the table. Names and types match `prisma db push`.
//
// ORDER: the columns must exist before the code that reads them is deployed
// (the Prisma client names every column of User and GlobalSettings in an
// unrestricted read). Same DDL as
// prisma/migrations/20261214120000_onboarding_endpoints.
// =============================================================================
'use strict';

const { LOCK_TIMEOUT } = require('./walkInTabDdl');

const LIMIT_LOCK_WAIT = `PERFORM set_config('lock_timeout', '${LOCK_TIMEOUT}', true);`;

const columnMissing = (table, column) => `NOT EXISTS (SELECT 1 FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = '${table}' AND column_name = '${column}')`;

const addColumn = (table, column, definition) => `DO $$ BEGIN
    IF ${columnMissing(table, column)} THEN
      ${LIMIT_LOCK_WAIT}
      ALTER TABLE "${table}" ADD COLUMN "${column}" ${definition};
    END IF;
  END $$;`;

const ONBOARDING_ENDPOINTS_DDL = Object.freeze([
    addColumn('User', 'howHeard', 'VARCHAR(24)'),
    addColumn('User', 'howHeardDetail', 'VARCHAR(80)'),
    addColumn('User', 'onboardingInterests', 'JSONB'),
    addColumn('User', 'referredByUserId', 'INTEGER'),
    addColumn('User', 'referralAppliedAt', 'TIMESTAMP(3)'),
    addColumn('GlobalSettings', 'referralApplyWindowDays', 'INTEGER NOT NULL DEFAULT 7'),

    `CREATE TABLE IF NOT EXISTS "HandleHold" (
    "id" TEXT NOT NULL,
    "handle" VARCHAR(30) NOT NULL,
    "handleKey" VARCHAR(30) NOT NULL,
    "deviceId" VARCHAR(64) NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "HandleHold_pkey" PRIMARY KEY ("id")
  );`,
    `CREATE UNIQUE INDEX IF NOT EXISTS "HandleHold_handleKey_key" ON "HandleHold"("handleKey");`,
    `CREATE UNIQUE INDEX IF NOT EXISTS "HandleHold_deviceId_key" ON "HandleHold"("deviceId");`,
    `CREATE INDEX IF NOT EXISTS "HandleHold_expiresAt_idx" ON "HandleHold"("expiresAt");`,
]);

module.exports = { ONBOARDING_ENDPOINTS_DDL };
