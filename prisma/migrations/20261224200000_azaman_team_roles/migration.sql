-- What each person does on the Azaman team: one row per person and role, so
-- someone can hold more than one. DEV is the only role now. One new type and
-- one new table: no existing table is altered. Admins are not here; an admin is
-- worked out from the account.
-- It replaces 20261224180000_dev_badge, which kept developers in "DevBadge". A
-- database that already has that table keeps it, unused, and its developers are
-- copied here with who gave the badge and when.
-- Apply this before starting the server that uses it.
-- The foreign keys take a short lock on "User"; if it is not free within five
-- seconds the migration stops and can be run again.
SET lock_timeout = '5s';

BEGIN;

CREATE TYPE "AzamanTeamRoleName" AS ENUM ('DEV');

CREATE TABLE "AzamanTeamRole" (
  "userId" INTEGER NOT NULL,
  "role" "AzamanTeamRoleName" NOT NULL,
  "givenById" INTEGER,
  "givenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "AzamanTeamRole_pkey" PRIMARY KEY ("userId", "role"),
  CONSTRAINT "AzamanTeamRole_userId_fkey" FOREIGN KEY ("userId")
    REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "AzamanTeamRole_givenById_fkey" FOREIGN KEY ("givenById")
    REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE INDEX "AzamanTeamRole_givenById_idx" ON "AzamanTeamRole"("givenById");

DO $$
BEGIN
  IF to_regclass('"DevBadge"') IS NOT NULL THEN
    INSERT INTO "AzamanTeamRole" ("userId", "role", "givenById", "givenAt")
    SELECT "userId", 'DEV', "givenById", "givenAt" FROM "DevBadge";
  END IF;
END
$$;

COMMIT;
