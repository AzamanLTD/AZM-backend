-- A station records manual totalizer readings. This grants no hardware access.
CREATE TABLE "FuelMeterReading" (
  "id" TEXT PRIMARY KEY,
  "locationId" TEXT NOT NULL REFERENCES "BusinessLocation"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "grade" VARCHAR(12) NOT NULL CHECK ("grade" IN ('PETROL', 'PREMIUM', 'DIESEL', 'LPG')),
  "meter" VARCHAR(24) NOT NULL CHECK (length(trim("meter")) > 0),
  "opening" DECIMAL(12,3) NOT NULL CHECK ("opening" >= 0 AND "opening" <> 'NaN'),
  "closing" DECIMAL(12,3) CHECK ("closing" >= "opening" AND "closing" <> 'NaN'),
  "priceGhs" DECIMAL(8,2),
  "openedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "closedAt" TIMESTAMP(3),
  "openedById" INTEGER REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  "closedById" INTEGER REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  "openRequestId" TEXT NOT NULL,
  "closeRequestId" TEXT,
  CHECK (("closing" IS NULL) = ("closedAt" IS NULL)),
  CHECK (("closing" IS NULL) = ("closeRequestId" IS NULL)),
  CHECK ("closedAt" >= "openedAt")
);
CREATE UNIQUE INDEX "FuelMeterReading_locationId_openRequestId_key" ON "FuelMeterReading"("locationId", "openRequestId");
CREATE UNIQUE INDEX "FuelMeterReading_locationId_closeRequestId_key" ON "FuelMeterReading"("locationId", "closeRequestId");
CREATE INDEX "FuelMeterReading_locationId_grade_closedAt_idx" ON "FuelMeterReading"("locationId", "grade", "closedAt");
CREATE UNIQUE INDEX "FuelMeterReading_one_open" ON "FuelMeterReading"("locationId", "grade", "meter") WHERE "closedAt" IS NULL;
