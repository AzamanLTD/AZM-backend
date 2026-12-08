-- The room bill (2026-12-08). Same DDL as infra/lib/stayFolioDdl.js
-- (applied by infra/install-business-os-overlay.js in the release chain and
-- at boot).

-- AlterTable
ALTER TABLE "GlobalSettings" ADD COLUMN "stayFolioEnabled" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "DineInTab" ADD COLUMN "reservationId" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "DineInTab_reservationId_key" ON "DineInTab"("reservationId");

-- AddForeignKey
ALTER TABLE "DineInTab" ADD CONSTRAINT "DineInTab_reservationId_fkey" FOREIGN KEY ("reservationId") REFERENCES "Reservation"("id") ON DELETE SET NULL ON UPDATE CASCADE;
