-- The waiter's floor (2026-12-08): which waiter looks after a dine-in tab.
--
-- Production applies the same DDL through infra/install-business-os-overlay.js
-- (infra/lib/waiterFloorDdl.js; release chain and boot), guarded so a re-run
-- changes nothing.

ALTER TABLE "DineInTab" ADD COLUMN "waiterUserId" INTEGER,
  ADD COLUMN "waiterAssignedAt" TIMESTAMP(3);

CREATE INDEX "DineInTab_businessProfileId_waiterUserId_idx" ON "DineInTab"("businessProfileId", "waiterUserId");
