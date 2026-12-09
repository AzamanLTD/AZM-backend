// infra/lib/tillQrSaleDdl.js
// =============================================================================
// Azaman pay by QR at the till (2026-12-08).
//
// The till rings up a sale and shows a QR; the customer scans it with the
// Azaman app and pays from their cedi wallet. This adds:
//
//   • GlobalSettings."tillQrPayEnabled" BOOLEAN NOT NULL DEFAULT false: the
//     admin switch. Off, no QR sale can be started.
//   • TillQrSale: one counter sale waiting to be paid. No BusinessOrder is
//     written until it is paid, so an unpaid sale is in no report and no
//     customer history.
//   • CHECKs: the status is one of four, the money is cedis and positive.
//
// Applied by infra/install-business-os-overlay.js, which runs in the release
// chain AND at every boot (src/boot/businessOS.js). The GlobalSettings step
// reads the catalogue first, so on a converged database it takes no lock; if
// it does alter the table it waits at most LOCK_TIMEOUT. The new table is
// created with IF NOT EXISTS (nobody else uses it yet) and has no foreign
// keys, so creating it locks no existing table.
//
// Names match what `prisma db push` gives the same schema, so the two paths
// converge. Same DDL as prisma/migrations/20261208180000_till_qr_pay.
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

const addConstraint = (table, name, definition) => `DO $$ BEGIN
    IF ${constraintMissing(table, name)} THEN
      ALTER TABLE "${table}" ADD CONSTRAINT "${name}" ${definition};
    END IF;
  END $$;`;

const TILL_QR_SALE_DDL = Object.freeze([
    `DO $$ BEGIN
    IF ${columnMissing('GlobalSettings', 'tillQrPayEnabled')} THEN
      ${LIMIT_LOCK_WAIT}
      ALTER TABLE "GlobalSettings" ADD COLUMN "tillQrPayEnabled" BOOLEAN NOT NULL DEFAULT false;
    END IF;
  END $$;`,

    `CREATE TABLE IF NOT EXISTS "TillQrSale" (
    "id" TEXT NOT NULL,
    "businessProfileId" TEXT NOT NULL,
    "orderRef" TEXT NOT NULL,
    "token" VARCHAR(64) NOT NULL,
    "status" VARCHAR(16) NOT NULL DEFAULT 'WAITING',
    "currency" VARCHAR(8) NOT NULL DEFAULT 'GHS',
    "subtotalGhs" DECIMAL(20,2) NOT NULL,
    "taxGhs" DECIMAL(20,2) NOT NULL DEFAULT 0,
    "amountGhs" DECIMAL(20,2) NOT NULL,
    "lines" JSONB NOT NULL,
    "taxLines" JSONB,
    "locationId" TEXT,
    "idempotencyKey" VARCHAR(128) NOT NULL,
    "createdById" INTEGER NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "paidAt" TIMESTAMP(3),
    "paidById" INTEGER,
    "orderId" TEXT,
    "escrowId" TEXT,
    "cancelledAt" TIMESTAMP(3),
    "cancelledById" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "TillQrSale_pkey" PRIMARY KEY ("id")
  );`,
    'CREATE UNIQUE INDEX IF NOT EXISTS "TillQrSale_orderRef_key" ON "TillQrSale"("orderRef");',
    'CREATE UNIQUE INDEX IF NOT EXISTS "TillQrSale_token_key" ON "TillQrSale"("token");',
    'CREATE UNIQUE INDEX IF NOT EXISTS "TillQrSale_orderId_key" ON "TillQrSale"("orderId");',
    'CREATE UNIQUE INDEX IF NOT EXISTS "TillQrSale_escrowId_key" ON "TillQrSale"("escrowId");',
    'CREATE INDEX IF NOT EXISTS "TillQrSale_businessProfileId_status_idx" ON "TillQrSale"("businessProfileId", "status");',
    'CREATE UNIQUE INDEX IF NOT EXISTS "TillQrSale_businessProfileId_idempotencyKey_key" ON "TillQrSale"("businessProfileId", "idempotencyKey");',
    addConstraint('TillQrSale', 'ck_tillqrsale_status', `CHECK ("status" IN ('WAITING', 'PAID', 'EXPIRED', 'CANCELLED'))`),
    addConstraint('TillQrSale', 'ck_tillqrsale_money', `CHECK (
        "currency" = 'GHS' AND "subtotalGhs" > 0 AND "taxGhs" >= 0 AND "amountGhs" = "subtotalGhs" + "taxGhs"
      )`),
    // A paid sale names its payer, its order and its payment; nothing else does.
    addConstraint('TillQrSale', 'ck_tillqrsale_paid_shape', `CHECK (
        ("status" = 'PAID') = ("paidAt" IS NOT NULL AND "paidById" IS NOT NULL AND "orderId" IS NOT NULL)
      )`),
]);

module.exports = { TILL_QR_SALE_DDL };
