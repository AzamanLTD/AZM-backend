-- Running a coach business from the phone. Additive only.
--   * A vehicle keeps more than one picture ("imageUrl" stays the first one).
--   * A vehicle's papers, each with an end date and a private sealed photo.
--     "lastReminder" is the last reminder that was sent (30, 7 or 1 days
--     before), so each goes out once.
--   * An owner who drives has no staff record: "employeeId" may be empty, and
--     "userId" says who it is.
--   * When a vehicle went to the workshop for a repair, and when it came back.
--   * A parcel has a short waybill number, a sealed handover code, the accounts
--     of sender and receiver where they have one, and one row for every step.
SET lock_timeout = '5s';

BEGIN;

ALTER TABLE "TransitVehicle" ADD COLUMN "imageUrls" JSONB;

ALTER TABLE "DriverAssignment" ALTER COLUMN "employeeId" DROP NOT NULL;

ALTER TABLE "VehicleMaintenance" ADD COLUMN "workshopAt" TIMESTAMP(3);
ALTER TABLE "VehicleMaintenance" ADD COLUMN "workshopBackAt" TIMESTAMP(3);

ALTER TABLE "CargoParcel" ADD COLUMN "waybillNumber" VARCHAR(12);
ALTER TABLE "CargoParcel" ADD COLUMN "handoverSealed" TEXT;
ALTER TABLE "CargoParcel" ADD COLUMN "handoverTries" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "CargoParcel" ADD COLUMN "senderUserId" INTEGER;
ALTER TABLE "CargoParcel" ADD COLUMN "receiverUserId" INTEGER;
CREATE UNIQUE INDEX "CargoParcel_waybillNumber_key" ON "CargoParcel"("waybillNumber");
CREATE INDEX "CargoParcel_senderUserId_idx" ON "CargoParcel"("senderUserId");
CREATE INDEX "CargoParcel_receiverUserId_idx" ON "CargoParcel"("receiverUserId");

CREATE TABLE "VehiclePaper" (
    "id" TEXT NOT NULL,
    "businessProfileId" TEXT NOT NULL,
    "vehicleId" TEXT NOT NULL,
    "kind" VARCHAR(20) NOT NULL,
    "label" VARCHAR(80),
    "endsOn" DATE NOT NULL,
    "sealedImage" TEXT,
    "photoBy" INTEGER,
    "photoAt" TIMESTAMP(3),
    "lastReminder" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "VehiclePaper_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "VehiclePaper_kind_check" CHECK ("kind" IN ('INSURANCE', 'ROADWORTHY', 'PERMIT', 'DRIVER_LICENCE', 'OTHER')),
    CONSTRAINT "VehiclePaper_vehicleId_fkey" FOREIGN KEY ("vehicleId") REFERENCES "TransitVehicle"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "VehiclePaper_vehicleId_idx" ON "VehiclePaper"("vehicleId");
CREATE INDEX "VehiclePaper_businessProfileId_idx" ON "VehiclePaper"("businessProfileId");
CREATE INDEX "VehiclePaper_endsOn_idx" ON "VehiclePaper"("endsOn");

CREATE TABLE "CargoParcelEvent" (
    "id" TEXT NOT NULL,
    "parcelId" TEXT NOT NULL,
    "step" VARCHAR(20) NOT NULL,
    "status" "CargoStatus" NOT NULL,
    "tripId" TEXT,
    "note" VARCHAR(300),
    "actorId" INTEGER,
    "actor" VARCHAR(120),
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "CargoParcelEvent_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "CargoParcelEvent_parcelId_fkey" FOREIGN KEY ("parcelId") REFERENCES "CargoParcel"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "CargoParcelEvent_parcelId_at_idx" ON "CargoParcelEvent"("parcelId", "at");

COMMIT;
