-- ─────────────────────────────────────────────────────────────────────────────
-- BusinessOrderItem currency contract: native-GHS line money (additive, re-runnable)
--
-- WHY THIS FILE EXISTS
-- An order knows its currency (BusinessOrder.currency, with amountGhs or
-- amountUsdc: see 2026-11-15-business-order-currency-contract.sql). Its LINES did
-- not: "unitPrice" and "lineTotal" are DECIMAL(20,8) with no currency, and every
-- reader treats them as USDC. A cedi till sale therefore had nowhere to put a
-- line price except a column that means dollars.
--
-- This file gives a cedi line its own columns, exact to the pesewa, and makes the
-- two representations mutually exclusive, exactly as the order contract does for
-- the order total:
--   * a USDC or legacy line carries "unitPrice" + "lineTotal" and NO cedi values;
--   * a cedi line carries "unitPriceGhs" + "lineTotalGhs" and NO USDC values.
-- A cedi line does not store 0 in the USDC columns: zero would read as "this item
-- cost 0.00 USDC", which is a different statement from "this line has no USDC
-- price". The USDC columns therefore become nullable.
--
-- WHY IT IS NOT A PRISMA MIGRATION
-- Production DDL comes from the overlay installers (npm run release). `prisma db
-- push` creates columns but no CHECK constraints, and the constraint is the point.
--
-- Every statement is top-level and idempotent (ADD COLUMN IF NOT EXISTS, DROP NOT
-- NULL, DROP CONSTRAINT IF EXISTS then ADD), so the file can be re-run safely.
-- Tooling must strip comment lines before splitting on the statement delimiter.
--
-- EXISTING ROWS: every line written before this file has both USDC values and
-- neither cedi value, which the shape check allows by construction. No backfill,
-- and no historical line is relabelled.
--
-- WHAT IT DOES NOT DO
--  * It cannot tie a line to its order's currency: a CHECK sees one row of one
--    table. The writer (services/businessOS/posOrderService.js) only writes cedi
--    lines on a GHS order, and the reader (readOrderLineAmount in
--    src/lib/businessOrderCurrency.js) refuses a line whose shape disagrees with
--    its order rather than guessing.
--  * It does not round. Postgres coerces to the column scale before a CHECK runs,
--    so a sub-pesewa value would arrive already rounded. Refusing sub-pesewa input
--    is the service's job, before the write.
-- ─────────────────────────────────────────────────────────────────────────────

ALTER TABLE "BusinessOrderItem" ADD COLUMN IF NOT EXISTS "unitPriceGhs" DECIMAL(20,2);
ALTER TABLE "BusinessOrderItem" ADD COLUMN IF NOT EXISTS "lineTotalGhs" DECIMAL(20,2);

-- A cedi line carries no USDC price at all, so these must admit NULL rather than
-- be filled with a cedi number (the defect this contract prevents) or a fake 0.
ALTER TABLE "BusinessOrderItem" ALTER COLUMN "unitPrice" DROP NOT NULL;
ALTER TABLE "BusinessOrderItem" ALTER COLUMN "lineTotal" DROP NOT NULL;

-- Exactly one representation per line. IS NULL / IS NOT NULL never evaluate to
-- NULL, so every branch is a real boolean and a half-filled line is refused.
ALTER TABLE "BusinessOrderItem" DROP CONSTRAINT IF EXISTS ck_businessorderitem_currency_shape;
ALTER TABLE "BusinessOrderItem" ADD CONSTRAINT ck_businessorderitem_currency_shape CHECK (
    ("unitPrice" IS NOT NULL AND "lineTotal" IS NOT NULL AND "unitPriceGhs" IS NULL     AND "lineTotalGhs" IS NULL)
 OR ("unitPrice" IS NULL     AND "lineTotal" IS NULL     AND "unitPriceGhs" IS NOT NULL AND "lineTotalGhs" IS NOT NULL)
);

-- A cedi line multiplies out: a positive unit price times the quantity, to the
-- pesewa. Only cedi lines are constrained, and none existed before this file, so
-- this cannot fail on historical data. A line with no cedi values passes here
-- (the comparison is NULL) and is judged by the shape check above.
ALTER TABLE "BusinessOrderItem" DROP CONSTRAINT IF EXISTS ck_businessorderitem_ghs_line_exact;
ALTER TABLE "BusinessOrderItem" ADD CONSTRAINT ck_businessorderitem_ghs_line_exact CHECK (
    "unitPriceGhs" IS NULL
 OR ("unitPriceGhs" > 0 AND "lineTotalGhs" = "unitPriceGhs" * "quantity")
);
