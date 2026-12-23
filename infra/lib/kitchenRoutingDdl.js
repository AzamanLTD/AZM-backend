// infra/lib/kitchenRoutingDdl.js
// =============================================================================
// Kitchen routing, the kitchen hold and stations (2026-12-07).
//
// The owner decided (7 Dec 2026) that each restaurant chooses how a dish
// added to a dine-in tab reaches the kitchen: straight away (AUTO) or after a
// waiter confirms it (CONFIRM), and that whoever runs the pass can put the
// kitchen on hold during a rush so new tickets queue until released. This adds:
//
//   • "KitchenOrderStatus" values PENDING (waiting for a waiter) and HELD
//     (queued while the kitchen is on hold);
//   • "EmployeeRole" value CASHIER (config/permissionTemplates.js);
//   • table "KitchenControl": per business ('*') or branch (a location id),
//     the routing and the hold switch, who set it and when;
//   • "CatalogSection"."station" VARCHAR(50): the kitchen station a menu
//     section's dishes go to;
//   • "KitchenOrder" "confirmedAt", "confirmedById", "releasedAt",
//     "releasedById": who let a ticket into the kitchen, and when.
//
// Applied by infra/install-business-os-overlay.js, which runs in the release
// chain AND at every boot (src/boot/businessOS.js), outside a transaction
// (ALTER TYPE ... ADD VALUE). As in walkInTabDdl.js, each ALTER TABLE step
// reads the catalogue first and changes only what is missing, so on a
// converged database it takes no lock; a step that does alter a table waits at
// most LOCK_TIMEOUT for its lock. Every new column is nullable, so adding it
// rewrites nothing. Names match what `prisma db push` gives the same schema.
//
// Same DDL as prisma/migrations/20261207200000_kitchen_routing.
// =============================================================================
'use strict';

const { LOCK_TIMEOUT } = require('./walkInTabDdl');

const LIMIT_LOCK_WAIT = `PERFORM set_config('lock_timeout', '${LOCK_TIMEOUT}', true);`;

const columnMissing = (table, column) => `NOT EXISTS (SELECT 1 FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = '${table}' AND column_name = '${column}')`;

const KITCHEN_ROUTING_DDL = Object.freeze([
    // Enum values cannot be added inside a transaction that then uses them;
    // the installer runs each statement on its own (autocommit).
    `ALTER TYPE "KitchenOrderStatus" ADD VALUE IF NOT EXISTS 'PENDING';`,
    `ALTER TYPE "KitchenOrderStatus" ADD VALUE IF NOT EXISTS 'HELD';`,
    `ALTER TYPE "EmployeeRole" ADD VALUE IF NOT EXISTS 'CASHIER';`,
    `CREATE TABLE IF NOT EXISTS "KitchenControl" (
    "id" TEXT NOT NULL,
    "businessProfileId" TEXT NOT NULL,
    "scopeKey" VARCHAR(64) NOT NULL,
    "kitchenRouting" VARCHAR(16),
    "holdActive" BOOLEAN NOT NULL DEFAULT false,
    "holdSetById" INTEGER,
    "holdSetAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "KitchenControl_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "KitchenControl_businessProfileId_fkey" FOREIGN KEY ("businessProfileId")
      REFERENCES "BusinessProfile"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT ck_kitchencontrol_routing CHECK ("kitchenRouting" IS NULL OR "kitchenRouting" IN ('AUTO', 'CONFIRM'))
  );`,
    `CREATE UNIQUE INDEX IF NOT EXISTS "KitchenControl_businessProfileId_scopeKey_key"
    ON "KitchenControl"("businessProfileId", "scopeKey");`,
    `DO $$ BEGIN
    IF ${columnMissing('CatalogSection', 'station')} THEN
      ${LIMIT_LOCK_WAIT}
      ALTER TABLE "CatalogSection" ADD COLUMN "station" VARCHAR(50);
    END IF;
  END $$;`,
    `DO $$ BEGIN
    IF ${columnMissing('KitchenOrder', 'confirmedAt')} THEN
      ${LIMIT_LOCK_WAIT}
      ALTER TABLE "KitchenOrder" ADD COLUMN "confirmedAt" TIMESTAMP(3);
    END IF;
    IF ${columnMissing('KitchenOrder', 'confirmedById')} THEN
      ${LIMIT_LOCK_WAIT}
      ALTER TABLE "KitchenOrder" ADD COLUMN "confirmedById" INTEGER;
    END IF;
    IF ${columnMissing('KitchenOrder', 'releasedAt')} THEN
      ${LIMIT_LOCK_WAIT}
      ALTER TABLE "KitchenOrder" ADD COLUMN "releasedAt" TIMESTAMP(3);
    END IF;
    IF ${columnMissing('KitchenOrder', 'releasedById')} THEN
      ${LIMIT_LOCK_WAIT}
      ALTER TABLE "KitchenOrder" ADD COLUMN "releasedById" INTEGER;
    END IF;
  END $$;`,
]);

module.exports = { KITCHEN_ROUTING_DDL };
