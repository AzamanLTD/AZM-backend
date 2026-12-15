// infra/lib/earlyAccessDdl.js
// =============================================================================
// Early-access sign-up and the launch-edition setting (15 Dec 2026): two new
// tables. Additive only; each statement checks first, so running it again
// changes nothing.
//
// Same DDL as prisma/migrations/20261215100000_early_access_waitlist, rendered
// from the models at the end of prisma/schema.prisma. The test
// __tests__/earlyAccess.schema.test.js keeps the three in step.
// =============================================================================
'use strict';

const EARLY_ACCESS_TABLES = Object.freeze(['EarlyAccessSignup', 'LaunchEditionSetting']);

const EARLY_ACCESS_DDL = Object.freeze([
    `CREATE TABLE IF NOT EXISTS "EarlyAccessSignup" (
    "id" TEXT NOT NULL,
    "feature" VARCHAR(30) NOT NULL,
    "userId" INTEGER,
    "contactKey" VARCHAR(260),
    "email" VARCHAR(254),
    "phone" VARCHAR(20),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "EarlyAccessSignup_pkey" PRIMARY KEY ("id")
);`,
    `CREATE TABLE IF NOT EXISTS "LaunchEditionSetting" (
    "id" INTEGER NOT NULL DEFAULT 1,
    "launchEdition" BOOLEAN NOT NULL DEFAULT true,
    "lockedFeatures" TEXT[] DEFAULT ARRAY['save', 'susu', 'bills', 'send', 'wallet_tools']::TEXT[],
    "updatedById" INTEGER,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "LaunchEditionSetting_pkey" PRIMARY KEY ("id")
);`,
    `CREATE UNIQUE INDEX IF NOT EXISTS "EarlyAccessSignup_userId_feature_key" ON "EarlyAccessSignup"("userId", "feature");`,
    `CREATE UNIQUE INDEX IF NOT EXISTS "EarlyAccessSignup_contactKey_feature_key" ON "EarlyAccessSignup"("contactKey", "feature");`,
    `CREATE INDEX IF NOT EXISTS "EarlyAccessSignup_feature_createdAt_idx" ON "EarlyAccessSignup"("feature", "createdAt");`,
    `DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'EarlyAccessSignup_userId_fkey') THEN
      PERFORM set_config('lock_timeout', '5s', true);
      ALTER TABLE "EarlyAccessSignup" ADD CONSTRAINT "EarlyAccessSignup_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;
  END $$;`,
]);

module.exports = { EARLY_ACCESS_DDL, EARLY_ACCESS_TABLES };
