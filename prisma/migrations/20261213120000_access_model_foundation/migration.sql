-- Permissions, custom roles and outlets, step one (13 Dec 2026).
-- Design note: AZM-Planning/design-notes/2026-12-13_permissions-and-outlets.md
--
-- ADDITIVE ONLY. Every statement either creates something new or drops a NOT
-- NULL; nothing is renamed, dropped, rewritten or backfilled, and no existing
-- row changes. Safe to run on a live database, and safe to run twice (each
-- statement checks first). It is NOT part of `npm run release` and no
-- installer under infra/ runs it: the owner applies it by hand, see the pull
-- request for the steps.
--
-- Lock cost: ALTER ... ADD COLUMN with a constant default and ALTER COLUMN
-- DROP NOT NULL do not rewrite the table; each waits at most 5 seconds for
-- its lock and then fails instead of queueing behind long transactions
-- (re-run it later).

SET lock_timeout = '5s';

-- CreateEnum
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
                 WHERE t.typname = 'OutletVertical' AND n.nspname = current_schema()) THEN
    CREATE TYPE "OutletVertical" AS ENUM ('EAT', 'SHOP', 'STAY', 'RIDE', 'FUEL');
  END IF;
END $$;

-- AlterTable
ALTER TABLE "BusinessProfile" ADD COLUMN IF NOT EXISTS "accessEpoch" INTEGER NOT NULL DEFAULT 0;

-- AlterTable: an outlet's coordinates become optional (an online-only shop or a
-- route office has none). Existing rows keep their coordinates.
ALTER TABLE "BusinessLocation" ADD COLUMN IF NOT EXISTS "vertical" "OutletVertical";
ALTER TABLE "BusinessLocation" ALTER COLUMN "latitude" DROP NOT NULL;
ALTER TABLE "BusinessLocation" ALTER COLUMN "longitude" DROP NOT NULL;

-- AlterTable
ALTER TABLE "DevicePairing" ADD COLUMN IF NOT EXISTS "locationId" TEXT;

-- CreateTable
CREATE TABLE IF NOT EXISTS "BusinessRole" (
    "id" TEXT NOT NULL,
    "businessProfileId" TEXT,
    "key" VARCHAR(60) NOT NULL,
    "label" VARCHAR(80) NOT NULL,
    "description" VARCHAR(300),
    "vertical" "OutletVertical",
    "permissions" TEXT[],
    "limits" JSONB NOT NULL DEFAULT '{}',
    "isSystem" BOOLEAN NOT NULL DEFAULT false,
    "basedOnRoleId" TEXT,
    "archivedAt" TIMESTAMP(3),
    "createdById" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BusinessRole_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "EmployeeRoleAssignment" (
    "id" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL,
    "businessProfileId" TEXT NOT NULL,
    "roleId" TEXT NOT NULL,
    "locationId" TEXT,
    "grants" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "revokes" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "limits" JSONB NOT NULL DEFAULT '{}',
    "startsAt" TIMESTAMP(3),
    "expiresAt" TIMESTAMP(3),
    "createdById" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "EmployeeRoleAssignment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "BusinessCollaborator" (
    "id" TEXT NOT NULL,
    "businessProfileId" TEXT NOT NULL,
    "userId" INTEGER NOT NULL,
    "roleId" TEXT NOT NULL,
    "status" VARCHAR(16) NOT NULL DEFAULT 'INVITED',
    "locationIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "inviteCodeHash" VARCHAR(64),
    "invitedById" INTEGER,
    "approvedById" INTEGER,
    "approvedAt" TIMESTAMP(3),
    "expiresAt" TIMESTAMP(3),
    "revokedAt" TIMESTAMP(3),
    "revokedById" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BusinessCollaborator_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "AccessChangeLog" (
    "id" TEXT NOT NULL,
    "businessProfileId" TEXT NOT NULL,
    "locationId" TEXT,
    "actorId" INTEGER,
    "actorKind" VARCHAR(16) NOT NULL,
    "subjectUserId" INTEGER,
    "subjectEmployeeId" TEXT,
    "action" VARCHAR(40) NOT NULL,
    "before" JSONB,
    "after" JSONB,
    "reason" VARCHAR(300),
    "ipAddress" TEXT,
    "deviceId" TEXT,
    "requestId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AccessChangeLog_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX IF NOT EXISTS "BusinessRole_businessProfileId_archivedAt_idx" ON "BusinessRole"("businessProfileId", "archivedAt");
CREATE INDEX IF NOT EXISTS "EmployeeRoleAssignment_employeeId_idx" ON "EmployeeRoleAssignment"("employeeId");
CREATE INDEX IF NOT EXISTS "EmployeeRoleAssignment_businessProfileId_locationId_idx" ON "EmployeeRoleAssignment"("businessProfileId", "locationId");
CREATE INDEX IF NOT EXISTS "EmployeeRoleAssignment_roleId_idx" ON "EmployeeRoleAssignment"("roleId");
CREATE INDEX IF NOT EXISTS "BusinessCollaborator_userId_status_idx" ON "BusinessCollaborator"("userId", "status");
CREATE UNIQUE INDEX IF NOT EXISTS "BusinessCollaborator_businessProfileId_userId_key" ON "BusinessCollaborator"("businessProfileId", "userId");
CREATE INDEX IF NOT EXISTS "AccessChangeLog_businessProfileId_createdAt_idx" ON "AccessChangeLog"("businessProfileId", "createdAt" DESC);
CREATE INDEX IF NOT EXISTS "AccessChangeLog_subjectUserId_createdAt_idx" ON "AccessChangeLog"("subjectUserId", "createdAt" DESC);

-- Indexes Prisma cannot express (the schema has no matching @@unique, so
-- `prisma migrate diff` shows them as drift to ignore):
--   one built-in role per key; one custom role per key per business;
--   one assignment of a role per person per outlet (or whole business).
CREATE UNIQUE INDEX IF NOT EXISTS "BusinessRole_builtin_key_uq" ON "BusinessRole"("key") WHERE "businessProfileId" IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS "BusinessRole_business_key_uq" ON "BusinessRole"("businessProfileId", "key") WHERE "businessProfileId" IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS "EmployeeRoleAssignment_person_role_outlet_uq" ON "EmployeeRoleAssignment"("employeeId", "roleId", COALESCE("locationId", ''));

-- AddForeignKey (each only when absent)
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'EmployeeRoleAssignment_employeeId_fkey') THEN
    ALTER TABLE "EmployeeRoleAssignment" ADD CONSTRAINT "EmployeeRoleAssignment_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "BusinessEmployee"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'EmployeeRoleAssignment_roleId_fkey') THEN
    ALTER TABLE "EmployeeRoleAssignment" ADD CONSTRAINT "EmployeeRoleAssignment_roleId_fkey" FOREIGN KEY ("roleId") REFERENCES "BusinessRole"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'EmployeeRoleAssignment_locationId_fkey') THEN
    ALTER TABLE "EmployeeRoleAssignment" ADD CONSTRAINT "EmployeeRoleAssignment_locationId_fkey" FOREIGN KEY ("locationId") REFERENCES "BusinessLocation"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'BusinessCollaborator_roleId_fkey') THEN
    ALTER TABLE "BusinessCollaborator" ADD CONSTRAINT "BusinessCollaborator_roleId_fkey" FOREIGN KEY ("roleId") REFERENCES "BusinessRole"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;
END $$;

-- AccessChangeLog is append-only: an UPDATE or DELETE of a row is refused.
CREATE OR REPLACE FUNCTION "AccessChangeLog_refuse_change"() RETURNS trigger AS $fn$
BEGIN
  RAISE EXCEPTION 'AccessChangeLog is append-only' USING ERRCODE = 'restrict_violation';
END;
$fn$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS "AccessChangeLog_append_only" ON "AccessChangeLog";
CREATE TRIGGER "AccessChangeLog_append_only"
  BEFORE UPDATE OR DELETE ON "AccessChangeLog"
  FOR EACH ROW EXECUTE FUNCTION "AccessChangeLog_refuse_change"();

RESET lock_timeout;
