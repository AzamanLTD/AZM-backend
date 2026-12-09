-- Azaman pay by QR at the till (2026-12-08). Same DDL as
-- infra/lib/tillQrSaleDdl.js (applied by infra/install-business-os-overlay.js
-- in the release chain and at boot).

-- AlterTable
ALTER TABLE "GlobalSettings" ADD COLUMN "tillQrPayEnabled" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "TillQrSale" (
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
);

-- CreateIndex
CREATE UNIQUE INDEX "TillQrSale_orderRef_key" ON "TillQrSale"("orderRef");

-- CreateIndex
CREATE UNIQUE INDEX "TillQrSale_token_key" ON "TillQrSale"("token");

-- CreateIndex
CREATE UNIQUE INDEX "TillQrSale_orderId_key" ON "TillQrSale"("orderId");

-- CreateIndex
CREATE UNIQUE INDEX "TillQrSale_escrowId_key" ON "TillQrSale"("escrowId");

-- CreateIndex
CREATE INDEX "TillQrSale_businessProfileId_status_idx" ON "TillQrSale"("businessProfileId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "TillQrSale_businessProfileId_idempotencyKey_key" ON "TillQrSale"("businessProfileId", "idempotencyKey");

-- CHECKs (not expressible in schema.prisma; same as the installer)
ALTER TABLE "TillQrSale" ADD CONSTRAINT "ck_tillqrsale_status" CHECK ("status" IN ('WAITING', 'PAID', 'EXPIRED', 'CANCELLED'));
ALTER TABLE "TillQrSale" ADD CONSTRAINT "ck_tillqrsale_money" CHECK ("currency" = 'GHS' AND "subtotalGhs" > 0 AND "taxGhs" >= 0 AND "amountGhs" = "subtotalGhs" + "taxGhs");
ALTER TABLE "TillQrSale" ADD CONSTRAINT "ck_tillqrsale_paid_shape" CHECK (("status" = 'PAID') = ("paidAt" IS NOT NULL AND "paidById" IS NOT NULL AND "orderId" IS NOT NULL));
