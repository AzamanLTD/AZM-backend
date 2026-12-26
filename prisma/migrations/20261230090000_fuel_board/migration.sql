-- What fuel a station has and at what price, as its own people said it, and
-- when. Information for drivers: nothing is sold or paid through it.
-- Additive only: one new table.
SET lock_timeout = '5s';

BEGIN;

CREATE TABLE "FuelBoardEntry" (
  "id" TEXT NOT NULL,
  "locationId" TEXT NOT NULL,
  "grade" VARCHAR(12) NOT NULL,
  "isAvailable" BOOLEAN NOT NULL,
  "saidAt" TIMESTAMP(3) NOT NULL,
  "saidById" INTEGER,
  "priceGhs" DECIMAL(8,2),
  "pricedAt" TIMESTAMP(3),
  "pricedById" INTEGER,
  CONSTRAINT "FuelBoardEntry_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "ck_fuelboard_grade" CHECK ("grade" IN ('PETROL', 'PREMIUM', 'DIESEL', 'LPG')),
  CONSTRAINT "ck_fuelboard_price" CHECK (("priceGhs" IS NULL AND "pricedAt" IS NULL) OR ("priceGhs" > 0 AND "pricedAt" IS NOT NULL)),
  CONSTRAINT "FuelBoardEntry_locationId_fkey" FOREIGN KEY ("locationId")
    REFERENCES "BusinessLocation"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "FuelBoardEntry_saidById_fkey" FOREIGN KEY ("saidById")
    REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "FuelBoardEntry_pricedById_fkey" FOREIGN KEY ("pricedById")
    REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- One line for each kind of fuel at a station.
CREATE UNIQUE INDEX "FuelBoardEntry_locationId_grade_key" ON "FuelBoardEntry"("locationId", "grade");

COMMIT;
