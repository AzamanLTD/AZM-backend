// infra/lib/devicePairingDdl.js
// =============================================================================
// Phone pairing (2026-12-08). See the DevicePairing note in prisma/schema.prisma.
//
//   • table "DevicePairing" (plain columns, no foreign keys) with its indexes;
//   • CHECK: a known status, a scan count that is never negative.
//
// Applied by infra/install-business-os-overlay.js (release chain and boot).
// CREATE ... IF NOT EXISTS and a catalogue-read before the CHECK, so a
// converged database takes no lock. Names match `prisma db push`.
//
// Same DDL as prisma/migrations/20261208150000_device_pairing.
// =============================================================================
'use strict';

const DEVICE_PAIRING_DDL = Object.freeze([
    `CREATE TABLE IF NOT EXISTS "DevicePairing" (
    "id" TEXT NOT NULL,
    "businessProfileId" TEXT NOT NULL,
    "createdById" INTEGER NOT NULL,
    "label" VARCHAR(60) NOT NULL,
    "tokenHash" VARCHAR(64) NOT NULL,
    "status" VARCHAR(16) NOT NULL DEFAULT 'PENDING',
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "staffUserId" INTEGER,
    "deviceName" VARCHAR(60),
    "pairedAt" TIMESTAMP(3),
    "endsAt" TIMESTAMP(3),
    "endedAt" TIMESTAMP(3),
    "endedById" INTEGER,
    "lastScanAt" TIMESTAMP(3),
    "scanCount" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "DevicePairing_pkey" PRIMARY KEY ("id")
  );`,
    `CREATE UNIQUE INDEX IF NOT EXISTS "DevicePairing_tokenHash_key" ON "DevicePairing"("tokenHash");`,
    `CREATE INDEX IF NOT EXISTS "DevicePairing_businessProfileId_status_idx" ON "DevicePairing"("businessProfileId", "status");`,
    `CREATE INDEX IF NOT EXISTS "DevicePairing_staffUserId_status_idx" ON "DevicePairing"("staffUserId", "status");`,
    `DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'DevicePairing_shape_check') THEN
      ALTER TABLE "DevicePairing" ADD CONSTRAINT "DevicePairing_shape_check" CHECK (
        "status" IN ('PENDING', 'PAIRED', 'ENDED')
        AND "scanCount" >= 0
      );
    END IF;
  END $$;`,
]);

module.exports = { DEVICE_PAIRING_DDL };
