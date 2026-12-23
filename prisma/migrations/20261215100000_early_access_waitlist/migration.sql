-- Early-access sign-up and the launch-edition setting (15 Dec 2026).
-- Design note: AZM-Planning/design-notes/2026-12-14_waitlist-backend-needs.md
--
-- ADDITIVE ONLY: two new tables, their indexes and one foreign key (a sign-up
-- row to its own "User", removed with the user). Nothing existing is altered,
-- renamed, dropped or backfilled. Safe to run twice (every statement checks
-- first). The same DDL is in infra/lib/earlyAccessDdl.js, run by
-- infra/install-early-access-overlay.js.
-- The owner applies this BEFORE deploying the code that reads the tables.
--
-- No rows are inserted: the launch-edition row (id 1) is created the first time
-- an admin saves it, and until then the code defaults (launch edition on, the
-- five early-access features locked) apply.

SET lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS "EarlyAccessSignup" (
    "id" TEXT NOT NULL,
    "feature" VARCHAR(30) NOT NULL,
    "userId" INTEGER,
    "contactKey" VARCHAR(260),
    "email" VARCHAR(254),
    "phone" VARCHAR(20),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "EarlyAccessSignup_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "LaunchEditionSetting" (
    "id" INTEGER NOT NULL DEFAULT 1,
    "launchEdition" BOOLEAN NOT NULL DEFAULT true,
    "lockedFeatures" TEXT[] DEFAULT ARRAY['save', 'susu', 'bills', 'send', 'wallet_tools']::TEXT[],
    "updatedById" INTEGER,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "LaunchEditionSetting_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "EarlyAccessSignup_userId_feature_key" ON "EarlyAccessSignup"("userId", "feature");

CREATE UNIQUE INDEX IF NOT EXISTS "EarlyAccessSignup_contactKey_feature_key" ON "EarlyAccessSignup"("contactKey", "feature");

CREATE INDEX IF NOT EXISTS "EarlyAccessSignup_feature_createdAt_idx" ON "EarlyAccessSignup"("feature", "createdAt");

DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'EarlyAccessSignup_userId_fkey') THEN
      PERFORM set_config('lock_timeout', '5s', true);
      ALTER TABLE "EarlyAccessSignup" ADD CONSTRAINT "EarlyAccessSignup_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;
  END $$;
