ALTER TABLE "ParcelRequest"
  ADD COLUMN "declinedAt" TIMESTAMP(3),
  ADD COLUMN "declineReason" TEXT,
  ADD COLUMN "declinedById" INTEGER,
  ADD CONSTRAINT "ParcelRequest_decline_state" CHECK (
    ("declinedAt" IS NULL AND "declineReason" IS NULL AND "declinedById" IS NULL)
    OR ("declinedAt" IS NOT NULL AND "declinedById" IS NOT NULL AND "declineReason" IS NOT NULL
        AND "declineReason" IN ('SIZE','WEIGHT','CONTENTS','CAPACITY','OTHER')
        AND "acceptedAt" IS NULL AND "cancelledAt" IS NULL AND "parcelId" IS NULL)
  );
