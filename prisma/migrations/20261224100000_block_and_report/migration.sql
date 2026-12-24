-- Blocking people and reporting content. Two new tables and three new types:
-- no existing table is altered and nothing is copied. The unused BLOCKED value
-- of "FriendshipStatus" stays unused: a block is a row of its own, so the
-- friendship and its messages are never touched by one.
-- Apply this before starting the server that uses it.
-- The foreign keys take a short lock on "User"; if it is not free within five
-- seconds the migration stops and can be run again.
SET lock_timeout = '5s';

BEGIN;

CREATE TYPE "ContentReportTarget" AS ENUM ('USER', 'DIRECT_MESSAGE', 'GROUP_MESSAGE', 'GROUP', 'STORY', 'BUSINESS_STORY', 'BUSINESS', 'REVIEW');
CREATE TYPE "ContentReportReason" AS ENUM ('SPAM', 'SCAM', 'HARASSMENT', 'HATE', 'NUDITY', 'VIOLENCE', 'CHILD_SAFETY', 'IMPERSONATION', 'OTHER');
CREATE TYPE "ContentReportStatus" AS ENUM ('OPEN', 'REVIEWING', 'ACTIONED', 'DISMISSED');

CREATE TABLE "UserBlock" (
  "id" TEXT NOT NULL,
  "blockerId" INTEGER NOT NULL,
  "blockedId" INTEGER NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "UserBlock_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "ck_userblock_not_self" CHECK ("blockerId" <> "blockedId"),
  CONSTRAINT "UserBlock_blockerId_fkey" FOREIGN KEY ("blockerId")
    REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "UserBlock_blockedId_fkey" FOREIGN KEY ("blockedId")
    REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "UserBlock_blockerId_blockedId_key" ON "UserBlock"("blockerId", "blockedId");
CREATE INDEX "UserBlock_blockedId_idx" ON "UserBlock"("blockedId");

CREATE TABLE "ContentReport" (
  "id" TEXT NOT NULL,
  "reporterId" INTEGER,
  "targetType" "ContentReportTarget" NOT NULL,
  "targetId" TEXT NOT NULL,
  "targetUserId" INTEGER,
  "reason" "ContentReportReason" NOT NULL,
  "details" VARCHAR(500),
  "snapshot" JSONB,
  "status" "ContentReportStatus" NOT NULL DEFAULT 'OPEN',
  "openKey" TEXT,
  "note" VARCHAR(1000),
  "reviewedById" INTEGER,
  "reviewedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "ContentReport_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "ck_contentreport_closed_has_no_open_key"
    CHECK ("openKey" IS NULL OR "status" IN ('OPEN', 'REVIEWING')),
  CONSTRAINT "ContentReport_reporterId_fkey" FOREIGN KEY ("reporterId")
    REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "ContentReport_targetUserId_fkey" FOREIGN KEY ("targetUserId")
    REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "ContentReport_reviewedById_fkey" FOREIGN KEY ("reviewedById")
    REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- One unfinished report per person per thing. NULLs never collide, so finished
-- reports do not count.
CREATE UNIQUE INDEX "ContentReport_openKey_key" ON "ContentReport"("openKey");
CREATE INDEX "ContentReport_status_createdAt_id_idx" ON "ContentReport"("status", "createdAt" DESC, "id" DESC);
CREATE INDEX "ContentReport_targetType_targetId_idx" ON "ContentReport"("targetType", "targetId");
CREATE INDEX "ContentReport_reporterId_idx" ON "ContentReport"("reporterId");
CREATE INDEX "ContentReport_targetUserId_idx" ON "ContentReport"("targetUserId");

COMMIT;
