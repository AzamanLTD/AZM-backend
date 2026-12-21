-- An owner's correction of a workshop receipt that was attached to the wrong
-- service entry. The first receipt is version 1 and stays in
-- "VehicleRepairReceipt" as it was; every correction is a further row here.
-- The primary key admits one correction of any given version. Only a new table:
-- no stored row is read, changed or backfilled.
SET lock_timeout = '5s';

CREATE TABLE "VehicleRepairReceiptCorrection" (
    "maintenanceId" TEXT NOT NULL,
    "revision" INTEGER NOT NULL,
    "version" INTEGER NOT NULL CHECK ("version" >= 2),
    "reason" VARCHAR(300) NOT NULL CHECK (btrim("reason") <> ''),
    "correctedBy" INTEGER NOT NULL,
    "actor" VARCHAR(120) NOT NULL,
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "sealedImage" TEXT NOT NULL,
    PRIMARY KEY ("maintenanceId","revision","version"),
    FOREIGN KEY ("maintenanceId","revision") REFERENCES "VehicleRepairReceipt"("maintenanceId","revision")
        ON DELETE CASCADE ON UPDATE CASCADE
);
