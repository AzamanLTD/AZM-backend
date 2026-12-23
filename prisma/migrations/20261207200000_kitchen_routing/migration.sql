-- Kitchen routing, the kitchen hold and stations (owner decision 7 Dec 2026).
--
-- Each restaurant chooses how a dish added to a dine-in tab reaches the
-- kitchen: straight away (AUTO) or after a waiter confirms it (CONFIRM, the
-- default, which is how every restaurant worked before). Whoever runs the pass
-- can put the kitchen on hold during a rush: new tickets queue as HELD until
-- released. Menu sections can name the kitchen station their dishes go to.
--
-- Production applies the same DDL through infra/install-business-os-overlay.js
-- (infra/lib/kitchenRoutingDdl.js; release chain and boot), guarded so a
-- re-run changes nothing.

ALTER TYPE "KitchenOrderStatus" ADD VALUE IF NOT EXISTS 'PENDING';
ALTER TYPE "KitchenOrderStatus" ADD VALUE IF NOT EXISTS 'HELD';
ALTER TYPE "EmployeeRole" ADD VALUE IF NOT EXISTS 'CASHIER';

CREATE TABLE "KitchenControl" (
    "id" TEXT NOT NULL,
    "businessProfileId" TEXT NOT NULL,
    "scopeKey" VARCHAR(64) NOT NULL,
    "kitchenRouting" VARCHAR(16),
    "holdActive" BOOLEAN NOT NULL DEFAULT false,
    "holdSetById" INTEGER,
    "holdSetAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "KitchenControl_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "KitchenControl_businessProfileId_fkey" FOREIGN KEY ("businessProfileId")
      REFERENCES "BusinessProfile"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT ck_kitchencontrol_routing CHECK ("kitchenRouting" IS NULL OR "kitchenRouting" IN ('AUTO', 'CONFIRM'))
);

CREATE UNIQUE INDEX "KitchenControl_businessProfileId_scopeKey_key" ON "KitchenControl"("businessProfileId", "scopeKey");

ALTER TABLE "CatalogSection" ADD COLUMN "station" VARCHAR(50);

ALTER TABLE "KitchenOrder" ADD COLUMN "confirmedAt" TIMESTAMP(3),
  ADD COLUMN "confirmedById" INTEGER,
  ADD COLUMN "releasedAt" TIMESTAMP(3),
  ADD COLUMN "releasedById" INTEGER;
