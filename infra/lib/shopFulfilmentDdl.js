// infra/lib/shopFulfilmentDdl.js
// =============================================================================
// Shop fulfilment (2026-12-08).
//
//   • BusinessOrder."fulfilment" VARCHAR(10), "shopStage" VARCHAR(24),
//     "shopStageAt" TIMESTAMP(3), "deliveryAddress" JSONB,
//     "handedOverById" INTEGER, "paymentMode" VARCHAR(10), "pickupLockedAt"
//     TIMESTAMP(3): nullable; "pickupCodeVersion" and "pickupFailedAttempts"
//     INTEGER NOT NULL DEFAULT 0 (a constant default, so adding them rewrites
//     nothing either). Existing orders are untouched.
//   • "CustomerAddress": a customer's saved delivery addresses, with its
//     userId index and a cascading foreign key to "User".
//
// Applied by infra/install-business-os-overlay.js (release chain AND every
// boot). Each step reads the catalogue first and changes only what is
// missing, so a converged database takes no lock; an ALTER waits at most
// LOCK_TIMEOUT for its lock. Names match `prisma db push`.
//
// Same DDL as prisma/migrations/20261208190000_shop_fulfilment.
// =============================================================================
'use strict';

const { LOCK_TIMEOUT } = require('./walkInTabDdl');

const LIMIT_LOCK_WAIT = `PERFORM set_config('lock_timeout', '${LOCK_TIMEOUT}', true);`;
const columnMissing = (table, column) => `NOT EXISTS (SELECT 1 FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = '${table}' AND column_name = '${column}')`;

const ORDER_COLUMNS = [
    ['fulfilment', 'VARCHAR(10)'],
    ['shopStage', 'VARCHAR(24)'],
    ['shopStageAt', 'TIMESTAMP(3)'],
    ['shopCourier', 'JSONB'],
    ['deliveryAddress', 'JSONB'],
    ['handedOverById', 'INTEGER'],
    ['paymentMode', 'VARCHAR(10)'],
    ['pickupCodeVersion', 'INTEGER NOT NULL DEFAULT 0'],
    ['pickupFailedAttempts', 'INTEGER NOT NULL DEFAULT 0'],
    ['pickupLockedAt', 'TIMESTAMP(3)'],
];

const SHOP_FULFILMENT_DDL = Object.freeze([
    `DO $$ BEGIN
${ORDER_COLUMNS.map(([column, type]) => `    IF ${columnMissing('BusinessOrder', column)} THEN
      ${LIMIT_LOCK_WAIT}
      ALTER TABLE "BusinessOrder" ADD COLUMN "${column}" ${type};
    END IF;`).join('\n')}
  END $$;`,
    `CREATE TABLE IF NOT EXISTS "CustomerAddress" (
    "id" TEXT NOT NULL,
    "userId" INTEGER NOT NULL,
    "label" VARCHAR(40),
    "line1" VARCHAR(200) NOT NULL,
    "area" VARCHAR(100),
    "city" VARCHAR(100),
    "landmark" VARCHAR(200),
    "phone" VARCHAR(20),
    "latitude" DOUBLE PRECISION,
    "longitude" DOUBLE PRECISION,
    "isDefault" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "CustomerAddress_pkey" PRIMARY KEY ("id")
  );`,
    `CREATE INDEX IF NOT EXISTS "CustomerAddress_userId_idx" ON "CustomerAddress"("userId");`,
    `DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint c
        JOIN pg_catalog.pg_class t ON t.oid = c.conrelid
        JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
        WHERE n.nspname = current_schema() AND t.relname = 'CustomerAddress' AND c.conname = 'CustomerAddress_userId_fkey') THEN
      ${LIMIT_LOCK_WAIT}
      ALTER TABLE "CustomerAddress" ADD CONSTRAINT "CustomerAddress_userId_fkey"
        FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;
  END $$;`,
]);

module.exports = { SHOP_FULFILMENT_DDL };
