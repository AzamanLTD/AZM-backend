-- Existing maintenance records keep their original cost and start with no journal.
ALTER TABLE "VehicleMaintenance" ADD COLUMN "journalVersion" INTEGER NOT NULL DEFAULT 0;
CREATE TABLE "VehicleRepairEvent" (
  "maintenanceId" TEXT NOT NULL REFERENCES "VehicleMaintenance"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "revision" INTEGER NOT NULL CHECK ("revision" > 0),
  "action" VARCHAR(12) NOT NULL CHECK ("action" IN ('QUOTE','APPROVE','DECLINE','COMPLETE')),
  "actorId" INTEGER NOT NULL,
  "actor" VARCHAR(120) NOT NULL,
  "amountGhs" DECIMAL(14,2),
  "workshop" VARCHAR(120),
  "note" VARCHAR(300),
  "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY ("maintenanceId","revision"),
  CHECK (CASE WHEN "action" = 'QUOTE' THEN "amountGhs" IS NOT NULL AND "amountGhs" > 0 AND "workshop" IS NOT NULL
              WHEN "action" = 'COMPLETE' THEN "amountGhs" IS NOT NULL AND "amountGhs" >= 0
              ELSE "amountGhs" IS NULL END)
);
