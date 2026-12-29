-- A station handoff only. No sales, payment or hardware records.
CREATE TABLE "FuelRequest" (
    "id" TEXT PRIMARY KEY,
    "locationId" TEXT NOT NULL REFERENCES "BusinessLocation"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "userId" INTEGER NOT NULL REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "requestId" UUID NOT NULL,
    "reference" VARCHAR(6) NOT NULL,
    "grade" VARCHAR(12) NOT NULL CHECK ("grade" IN ('PETROL','PREMIUM','DIESEL','LPG')),
    "amountGhs" DECIMAL(8,2) NOT NULL CHECK ("amountGhs" > 0 AND "amountGhs" <> 'NaN'),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "cancelledAt" TIMESTAMP(3),
    "acknowledgedAt" TIMESTAMP(3),
    "acknowledgedBy" INTEGER REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CHECK ("expiresAt" > "createdAt"),
    CHECK ("cancelledAt" IS NULL OR "acknowledgedAt" IS NULL)
);
CREATE UNIQUE INDEX "FuelRequest_reference_key" ON "FuelRequest"("reference");
CREATE UNIQUE INDEX "FuelRequest_userId_requestId_key" ON "FuelRequest"("userId", "requestId");
CREATE INDEX "FuelRequest_userId_createdAt_idx" ON "FuelRequest"("userId", "createdAt");
CREATE INDEX "FuelRequest_locationId_expiresAt_idx" ON "FuelRequest"("locationId", "expiresAt");
