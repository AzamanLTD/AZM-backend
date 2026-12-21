SET lock_timeout = '5s';

CREATE TABLE "VehicleRepairReceipt" (
    "maintenanceId" TEXT NOT NULL,
    "revision" INTEGER NOT NULL,
    "uploadedBy" INTEGER NOT NULL,
    "uploadedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "sealedImage" TEXT NOT NULL,
    PRIMARY KEY ("maintenanceId","revision"),
    FOREIGN KEY ("maintenanceId","revision") REFERENCES "VehicleRepairEvent"("maintenanceId","revision")
        ON DELETE CASCADE ON UPDATE CASCADE
);
