CREATE TABLE "ParcelRequest" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" INTEGER NOT NULL REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "requestId" TEXT NOT NULL,
    "transitTripId" TEXT NOT NULL REFERENCES "TransitTrip"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "senderName" TEXT NOT NULL,
    "senderPhone" TEXT NOT NULL,
    "receiverName" TEXT NOT NULL,
    "receiverPhone" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "size" TEXT NOT NULL,
    "weightKg" DOUBLE PRECISION NOT NULL,
    "fragile" BOOLEAN NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "cancelledAt" TIMESTAMP(3),
    "acceptedAt" TIMESTAMP(3),
    "parcelId" TEXT
);
CREATE UNIQUE INDEX "ParcelRequest_parcelId_key" ON "ParcelRequest"("parcelId");
CREATE UNIQUE INDEX "ParcelRequest_userId_requestId_key" ON "ParcelRequest"("userId","requestId");
CREATE INDEX "ParcelRequest_userId_createdAt_idx" ON "ParcelRequest"("userId","createdAt");
CREATE INDEX "ParcelRequest_transitTripId_acceptedAt_cancelledAt_idx" ON "ParcelRequest"("transitTripId","acceptedAt","cancelledAt");
