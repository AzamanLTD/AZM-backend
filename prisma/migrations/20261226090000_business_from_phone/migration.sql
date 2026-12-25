-- Running a business from the phone. Additive only.
--   * The business's notices gain one general kind, for a request that waits (a
--     stay, a day off, a change of shift). What it is about and what it opens is
--     in the notice's own metadata (services/tellBusiness.js).
--   * Pay that two people agreed on in cedis is kept in cedis. Until now it was
--     turned into USDC when saved, so it moved with the rate. Empty means the pay
--     was agreed before this, and only the older columns say it.
SET lock_timeout = '5s';

BEGIN;

ALTER TYPE "BizNotifType" ADD VALUE IF NOT EXISTS 'BUSINESS_UPDATE';

ALTER TABLE "BusinessEmployee" ADD COLUMN "salaryAmountGhs" DECIMAL(20,2);
ALTER TABLE "BusinessEmployee" ADD COLUMN "hourlyRateGhs" DECIMAL(20,2);

COMMIT;
