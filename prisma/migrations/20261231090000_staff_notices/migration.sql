-- Staff read the notices of the business that belong to their work, each with
-- their own "read" marks: everything up to noticesReadAt, and single ones after.
-- Additive only: one new column and one new table.
SET lock_timeout = '5s';

BEGIN;

ALTER TABLE "BusinessEmployee" ADD COLUMN "noticesReadAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

CREATE TABLE "BusinessNoticeRead" (
    "employeeId" TEXT NOT NULL,
    "notificationId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BusinessNoticeRead_pkey" PRIMARY KEY ("employeeId", "notificationId")
);

CREATE INDEX "BusinessNoticeRead_notificationId_idx" ON "BusinessNoticeRead"("notificationId");

ALTER TABLE "BusinessNoticeRead" ADD CONSTRAINT "BusinessNoticeRead_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "BusinessEmployee"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "BusinessNoticeRead" ADD CONSTRAINT "BusinessNoticeRead_notificationId_fkey" FOREIGN KEY ("notificationId") REFERENCES "BusinessNotification"("id") ON DELETE CASCADE ON UPDATE CASCADE;

COMMIT;
