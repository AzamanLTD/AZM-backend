-- How Azaman takes part in money: 1 records, 2 a provider takes payments,
-- 3 Azaman holds money (services/moneyPhase.js). Everybody starts at 1.
SET lock_timeout = '5s';

BEGIN;

ALTER TABLE "LaunchEditionSetting"
  ADD COLUMN "moneyPhase" INTEGER NOT NULL DEFAULT 1,
  ADD CONSTRAINT "LaunchEditionSetting_moneyPhase_check" CHECK ("moneyPhase" BETWEEN 1 AND 3);

COMMIT;
