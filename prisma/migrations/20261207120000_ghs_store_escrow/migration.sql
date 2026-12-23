-- Cedi store checkout, phase 1: a SmartEscrow can hold native cedis.
--
-- A cedi-priced store purchase is paid from the customer's native cedi wallet
-- (User.nativeGhsBalance / ledger ghs:user:{id}:liability) into a GHS escrow
-- and released in cedis to the merchant's native cedi wallet. The cedi hold
-- itself lives in ledger accounts (ghs:escrow:escrow-{id}:locked|dispute), not
-- in a User column, so no User column is added.
--
-- The release path is infra/install-business-currency-overlay.js, which applies
-- prisma/sql/2026-12-07-smart-escrow-currency-contract.sql (same columns, plus
-- the CHECKs) and adds the switch below. This migration keeps a migrate-based
-- provisioning path in step with schema.prisma. Every statement is idempotent,
-- so it is a no-op where the installer already ran.
--
-- Existing rows: currency NULL (= USDC), amountUsdc and feeUsdc already set, no
-- cedi values. Nothing is backfilled or relabelled.

ALTER TABLE "SmartEscrow" ADD COLUMN IF NOT EXISTS "currency" VARCHAR(8);
ALTER TABLE "SmartEscrow" ADD COLUMN IF NOT EXISTS "amountGhs" DECIMAL(20,2);
ALTER TABLE "SmartEscrow" ADD COLUMN IF NOT EXISTS "feeGhs" DECIMAL(20,2);
ALTER TABLE "SmartEscrow" ALTER COLUMN "amountUsdc" DROP NOT NULL;
ALTER TABLE "SmartEscrow" ALTER COLUMN "feeUsdc" DROP NOT NULL;

ALTER TABLE "SmartEscrow" DROP CONSTRAINT IF EXISTS ck_smartescrow_currency_allowed;
ALTER TABLE "SmartEscrow" ADD CONSTRAINT ck_smartescrow_currency_allowed CHECK (
    "currency" IS NULL OR "currency" IN ('GHS', 'USDC')
);

ALTER TABLE "SmartEscrow" DROP CONSTRAINT IF EXISTS ck_smartescrow_currency_shape;
ALTER TABLE "SmartEscrow" ADD CONSTRAINT ck_smartescrow_currency_shape CHECK (
    (COALESCE("currency", '') = 'GHS'
        AND "currency" IS NOT NULL
        AND "amountUsdc" IS NULL
        AND "feeUsdc" IS NULL
        AND "amountGhs" IS NOT NULL
        AND COALESCE("amountGhs", 0) > 0
        AND "feeGhs" IS NOT NULL
        AND COALESCE("feeGhs", -1) >= 0)
 OR (COALESCE("currency", '') <> 'GHS'
        AND "amountUsdc" IS NOT NULL
        AND "feeUsdc" IS NOT NULL
        AND "amountGhs" IS NULL
        AND "feeGhs" IS NULL)
);

-- How the payer funded a cedi escrow. The escrow is always cedis and the
-- merchant is always released cedis; this records the payer's side only, so a
-- refund can go back to the source it came from. 'GHS_WALLET' is the only
-- source accepted today. 'USDC_CONVERTED' (USDC converted at a server-locked
-- rate) is reserved: its amount, rate and quote id columns exist so the shape
-- is ready, and the rule below keeps them empty for any other source.
ALTER TABLE "SmartEscrow" ADD COLUMN IF NOT EXISTS "fundingSource" VARCHAR(16);
ALTER TABLE "SmartEscrow" ADD COLUMN IF NOT EXISTS "fundingUsdc" DECIMAL(20,8);
ALTER TABLE "SmartEscrow" ADD COLUMN IF NOT EXISTS "fundingRateGhsPerUsdc" DECIMAL(20,8);
ALTER TABLE "SmartEscrow" ADD COLUMN IF NOT EXISTS "fundingQuoteId" VARCHAR(64);

ALTER TABLE "SmartEscrow" DROP CONSTRAINT IF EXISTS ck_smartescrow_funding_source;
ALTER TABLE "SmartEscrow" ADD CONSTRAINT ck_smartescrow_funding_source CHECK (
    ("fundingSource" IS NULL
        AND "fundingUsdc" IS NULL AND "fundingRateGhsPerUsdc" IS NULL AND "fundingQuoteId" IS NULL)
 OR (COALESCE("fundingSource", '') = 'GHS_WALLET'
        AND COALESCE("currency", '') = 'GHS'
        AND "fundingUsdc" IS NULL AND "fundingRateGhsPerUsdc" IS NULL AND "fundingQuoteId" IS NULL)
 OR (COALESCE("fundingSource", '') = 'USDC_CONVERTED'
        AND COALESCE("currency", '') = 'GHS'
        AND "fundingUsdc" IS NOT NULL AND COALESCE("fundingUsdc", 0) > 0
        AND "fundingRateGhsPerUsdc" IS NOT NULL AND COALESCE("fundingRateGhsPerUsdc", 0) > 0
        AND "fundingQuoteId" IS NOT NULL)
);

-- The cedi purchase switch: OFF until an admin turns it on.
ALTER TABLE "GlobalSettings"
  ADD COLUMN IF NOT EXISTS "nativeGhsPurchaseEnabled" BOOLEAN NOT NULL DEFAULT false;

-- The escrow fee on a cedi sale. NULL: the same percentage as USDC.
ALTER TABLE "GlobalSettings" ADD COLUMN IF NOT EXISTS "smartEscrowFeePctGhs" DECIMAL(6,4);
ALTER TABLE "GlobalSettings" DROP CONSTRAINT IF EXISTS ck_globalsettings_escrow_fee_ghs_range;
ALTER TABLE "GlobalSettings" ADD CONSTRAINT ck_globalsettings_escrow_fee_ghs_range CHECK (
    "smartEscrowFeePctGhs" IS NULL
 OR ("smartEscrowFeePctGhs" >= 0 AND "smartEscrowFeePctGhs" <= 1)
);
