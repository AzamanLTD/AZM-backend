-- Hiding what was reported, and putting it back. A hidden thing is never
-- deleted: "ContentHide" keeps who hid it, why, and what the thing looked like.
-- Additive only: one new table, one new report target and one empty column on
-- three tables.
SET lock_timeout = '5s';

BEGIN;

ALTER TYPE "ContentReportTarget" ADD VALUE IF NOT EXISTS 'PRODUCT';

ALTER TABLE "Story" ADD COLUMN "hiddenAt" TIMESTAMP(3);
ALTER TABLE "BusinessReview" ADD COLUMN "hiddenAt" TIMESTAMP(3);
ALTER TABLE "BusinessProduct" ADD COLUMN "hiddenAt" TIMESTAMP(3);

-- A product Azaman hid cannot be put back on sale by the shop, whichever page
-- tries it. Checked for new writes; every row there is now has no "hiddenAt".
ALTER TABLE "BusinessProduct" ADD CONSTRAINT "ck_businessproduct_hidden_is_off"
  CHECK ("hiddenAt" IS NULL OR "isActive" = false) NOT VALID;

CREATE TABLE "ContentHide" (
  "id" TEXT NOT NULL,
  "targetType" "ContentReportTarget" NOT NULL,
  "targetId" TEXT NOT NULL,
  "targetUserId" INTEGER,
  "reportId" TEXT,
  "openKey" TEXT,
  "before" JSONB,
  "reason" VARCHAR(500) NOT NULL,
  "hiddenById" INTEGER,
  "hiddenAt" TIMESTAMP(3) NOT NULL,
  "putBackById" INTEGER,
  "putBackAt" TIMESTAMP(3),
  "putBackReason" VARCHAR(500),
  CONSTRAINT "ContentHide_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "ck_contenthide_open_until_put_back" CHECK (("openKey" IS NULL) = ("putBackAt" IS NOT NULL)),
  CONSTRAINT "ContentHide_targetUserId_fkey" FOREIGN KEY ("targetUserId")
    REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "ContentHide_reportId_fkey" FOREIGN KEY ("reportId")
    REFERENCES "ContentReport"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "ContentHide_hiddenById_fkey" FOREIGN KEY ("hiddenById")
    REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "ContentHide_putBackById_fkey" FOREIGN KEY ("putBackById")
    REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- One thing is hidden once at a time.
CREATE UNIQUE INDEX "ContentHide_openKey_key" ON "ContentHide"("openKey");
CREATE INDEX "ContentHide_targetUserId_hiddenAt_idx" ON "ContentHide"("targetUserId", "hiddenAt" DESC);
CREATE INDEX "ContentHide_reportId_idx" ON "ContentHide"("reportId");

COMMIT;
