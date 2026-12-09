// infra/lib/waiterFloorDdl.js
// =============================================================================
// The waiter's floor (2026-12-08): which waiter looks after a dine-in tab.
//
//   • "DineInTab"."waiterUserId" INTEGER (nullable): the User who took the
//     table (the owner or an employee). Plain column, no foreign key, like
//     "KitchenOrder"."confirmedById".
//   • "DineInTab"."waiterAssignedAt" TIMESTAMP(3) (nullable).
//   • index "DineInTab_businessProfileId_waiterUserId_idx".
//
// Applied by infra/install-business-os-overlay.js (release chain and boot).
// As in kitchenRoutingDdl.js, the ALTER TABLE step reads the catalogue first
// and changes only what is missing, so a converged database takes no lock; a
// step that does alter the table waits at most LOCK_TIMEOUT. Both columns are
// nullable, so adding them rewrites nothing. Names match `prisma db push`.
//
// Same DDL as prisma/migrations/20261208120000_waiter_floor.
// =============================================================================
'use strict';

const { LOCK_TIMEOUT } = require('./walkInTabDdl');

const LIMIT_LOCK_WAIT = `PERFORM set_config('lock_timeout', '${LOCK_TIMEOUT}', true);`;

const columnMissing = (table, column) => `NOT EXISTS (SELECT 1 FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = '${table}' AND column_name = '${column}')`;

const WAITER_FLOOR_DDL = Object.freeze([
    `DO $$ BEGIN
    IF ${columnMissing('DineInTab', 'waiterUserId')} THEN
      ${LIMIT_LOCK_WAIT}
      ALTER TABLE "DineInTab" ADD COLUMN "waiterUserId" INTEGER;
    END IF;
    IF ${columnMissing('DineInTab', 'waiterAssignedAt')} THEN
      ${LIMIT_LOCK_WAIT}
      ALTER TABLE "DineInTab" ADD COLUMN "waiterAssignedAt" TIMESTAMP(3);
    END IF;
  END $$;`,
    `CREATE INDEX IF NOT EXISTS "DineInTab_businessProfileId_waiterUserId_idx"
    ON "DineInTab"("businessProfileId", "waiterUserId");`,
]);

module.exports = { WAITER_FLOOR_DDL };
