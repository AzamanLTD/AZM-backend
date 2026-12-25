-- A payroll row keeps the cedis it was worked out in, when the pay was agreed in
-- cedis. Empty means an older row: only its USDC columns say what it came to.
-- netAmountGhs is also empty when part of the wage was taken early in USDC.
SET lock_timeout = '5s';

BEGIN;

ALTER TABLE "PayrollRecord" ADD COLUMN "baseAmountGhs" DECIMAL(20,2);
ALTER TABLE "PayrollRecord" ADD COLUMN "overtimeAmountGhs" DECIMAL(20,2);
ALTER TABLE "PayrollRecord" ADD COLUMN "grossAmountGhs" DECIMAL(20,2);
ALTER TABLE "PayrollRecord" ADD COLUMN "netAmountGhs" DECIMAL(20,2);

COMMIT;
