-- ─────────────────────────────────────────────────────────────────────────────
-- Native-GHS currency contract for SmartEscrow (cedi store checkout, phase 1)
-- (additive, re-runnable)
--
-- A cedi-priced store purchase is paid from the customer's native cedi wallet
-- into a GHS escrow and released in cedis to the merchant's native cedi wallet.
-- The escrow row says which money it holds:
--   currency NULL or 'USDC' — a USDC escrow, exactly as before: amountUsdc and
--                             feeUsdc carry the money, amountGhs/feeGhs are NULL.
--   currency 'GHS'          — a cedi escrow: amountGhs/feeGhs (2dp pesewas)
--                             carry the money, amountUsdc/feeUsdc are NULL
--                             (a cedi escrow holds no USDC, so the USDC columns
--                             admit NULL rather than a fake 0).
-- The cedi hold is NOT a User column: it lives in the ledger accounts
-- ghs:escrow:escrow-{id}:locked and ghs:escrow:escrow-{id}:dispute.
--
-- WHY THIS FILE EXISTS AND IS NOT ONLY A PRISMA MIGRATION
-- Production gets DDL from the release installers, and `prisma db push`
-- creates columns but NOT CHECK constraints. The shape rule below is the
-- point of the change, so it is SQL applied by
-- infra/install-business-currency-overlay.js (already in the release chain),
-- and the same file is applied by the real-PostgreSQL contract suite. The
-- service layer (services/escrowService.js) enforces the same rule, so the
-- invariant still holds if this file is missed.
--
-- Every statement is top-level and idempotent (DROP ... IF EXISTS then ADD, or
-- ADD COLUMN IF NOT EXISTS), so the file can be re-run safely. Tooling must
-- strip comment lines before splitting on the semicolon.
--
-- NULL-SAFE ON PURPOSE: a CHECK passes when it evaluates to NULL, so every
-- nullable comparison below is COALESCE-guarded and every branch is a real
-- boolean.
--
-- LEGACY DATA: every existing row has currency NULL, a non-NULL amountUsdc and
-- feeUsdc, and no cedi values, so it satisfies the shape rule by construction.
-- No backfill, no relabelling.
-- ─────────────────────────────────────────────────────────────────────────────

ALTER TABLE "SmartEscrow" ADD COLUMN IF NOT EXISTS "currency" VARCHAR(8);
ALTER TABLE "SmartEscrow" ADD COLUMN IF NOT EXISTS "amountGhs" DECIMAL(20,2);
ALTER TABLE "SmartEscrow" ADD COLUMN IF NOT EXISTS "feeGhs" DECIMAL(20,2);

-- A cedi escrow holds no USDC: the USDC columns admit NULL.
ALTER TABLE "SmartEscrow" ALTER COLUMN "amountUsdc" DROP NOT NULL;
ALTER TABLE "SmartEscrow" ALTER COLUMN "feeUsdc" DROP NOT NULL;

ALTER TABLE "SmartEscrow" DROP CONSTRAINT IF EXISTS ck_smartescrow_currency_allowed;
ALTER TABLE "SmartEscrow" ADD CONSTRAINT ck_smartescrow_currency_allowed CHECK (
    "currency" IS NULL OR "currency" IN ('GHS', 'USDC')
);

-- Exactly one money: a GHS escrow carries a positive cedi amount and a
-- non-negative cedi fee and no USDC; any other escrow carries its USDC amount
-- and fee (both NOT NULL, as before this file) and no cedis.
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

-- The escrow fee on a cedi sale, set per currency. NULL: the same percentage
-- as USDC (smartEscrowFeePct).
ALTER TABLE "GlobalSettings" ADD COLUMN IF NOT EXISTS "smartEscrowFeePctGhs" DECIMAL(6,4);

ALTER TABLE "GlobalSettings" DROP CONSTRAINT IF EXISTS ck_globalsettings_escrow_fee_ghs_range;
ALTER TABLE "GlobalSettings" ADD CONSTRAINT ck_globalsettings_escrow_fee_ghs_range CHECK (
    "smartEscrowFeePctGhs" IS NULL
 OR ("smartEscrowFeePctGhs" >= 0 AND "smartEscrowFeePctGhs" <= 1)
);
