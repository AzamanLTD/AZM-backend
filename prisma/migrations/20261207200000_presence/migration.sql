-- Presence: "You're at <venue>". The app proves it is near a business
-- location (a registered Bluetooth beacon; until beacons are installed, a
-- recent venue signal or GPS near the location) and the server opens a short
-- presence session there. Nothing here moves money.
--
-- GlobalSettings."presenceEnabled" is the rollout switch, OFF for every
-- existing database. The Prisma client ignores the column (@ignore); the
-- server reads it with raw SQL and treats a missing column as OFF.
--
-- Production applies the same DDL through infra/install-business-os-overlay.js
-- (infra/lib/presenceDdl.js; release chain and boot), guarded so a re-run
-- changes nothing.

-- AlterTable
ALTER TABLE "GlobalSettings" ADD COLUMN     "presenceEnabled" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "PresenceBeacon" (
    "id" TEXT NOT NULL,
    "businessProfileId" TEXT NOT NULL,
    "locationId" TEXT NOT NULL,
    "label" VARCHAR(80) NOT NULL,
    "frameType" VARCHAR(16) NOT NULL,
    "beaconKey" VARCHAR(80) NOT NULL,
    "ibeaconUuid" VARCHAR(32),
    "major" INTEGER,
    "minor" INTEGER,
    "eddystoneNamespace" VARCHAR(20),
    "eddystoneInstance" VARCHAR(12),
    "zone" VARCHAR(60),
    "floor" VARCHAR(20),
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "lastSeenAt" TIMESTAMP(3),
    "retiredAt" TIMESTAMP(3),
    "rotatedFromId" VARCHAR(36),
    "createdById" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PresenceBeacon_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PresenceChallenge" (
    "id" TEXT NOT NULL,
    "userId" INTEGER NOT NULL,
    "nonceHash" VARCHAR(64) NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "consumedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PresenceChallenge_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PresenceSession" (
    "id" TEXT NOT NULL,
    "userId" INTEGER NOT NULL,
    "businessProfileId" TEXT NOT NULL,
    "locationId" TEXT NOT NULL,
    "role" VARCHAR(16) NOT NULL,
    "method" VARCHAR(16) NOT NULL,
    "signal" VARCHAR(20) NOT NULL,
    "beaconId" VARCHAR(36),
    "employeeId" VARCHAR(36),
    "tokenHash" VARCHAR(64),
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "endedAt" TIMESTAMP(3),

    CONSTRAINT "PresenceSession_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PresencePreference" (
    "userId" INTEGER NOT NULL,
    "nearbyDiscovery" BOOLEAN NOT NULL DEFAULT false,
    "notifications" BOOLEAN NOT NULL DEFAULT false,
    "personalisation" BOOLEAN NOT NULL DEFAULT false,
    "shareWithVenue" BOOLEAN NOT NULL DEFAULT false,
    "consentVersion" INTEGER NOT NULL DEFAULT 0,
    "consentedAt" TIMESTAMP(3),
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PresencePreference_pkey" PRIMARY KEY ("userId")
);

-- CreateTable
CREATE TABLE "PresenceEvent" (
    "id" TEXT NOT NULL,
    "userId" INTEGER NOT NULL,
    "eventType" VARCHAR(40) NOT NULL,
    "locationId" VARCHAR(36),
    "occurredAt" TIMESTAMP(3) NOT NULL,
    "dedupeKey" VARCHAR(160) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PresenceEvent_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "PresenceBeacon_businessProfileId_locationId_idx" ON "PresenceBeacon"("businessProfileId", "locationId");

-- CreateIndex
CREATE INDEX "PresenceBeacon_beaconKey_idx" ON "PresenceBeacon"("beaconKey");

-- CreateIndex
CREATE INDEX "PresenceChallenge_userId_createdAt_idx" ON "PresenceChallenge"("userId", "createdAt");

-- CreateIndex
CREATE INDEX "PresenceSession_userId_endedAt_idx" ON "PresenceSession"("userId", "endedAt");

-- CreateIndex
CREATE INDEX "PresenceSession_businessProfileId_locationId_expiresAt_idx" ON "PresenceSession"("businessProfileId", "locationId", "expiresAt");

-- CreateIndex
CREATE INDEX "PresenceEvent_locationId_occurredAt_idx" ON "PresenceEvent"("locationId", "occurredAt");

-- CreateIndex
CREATE UNIQUE INDEX "PresenceEvent_userId_dedupeKey_key" ON "PresenceEvent"("userId", "dedupeKey");

-- AddForeignKey
ALTER TABLE "PresenceBeacon" ADD CONSTRAINT "PresenceBeacon_businessProfileId_fkey" FOREIGN KEY ("businessProfileId") REFERENCES "BusinessProfile"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PresenceBeacon" ADD CONSTRAINT "PresenceBeacon_locationId_fkey" FOREIGN KEY ("locationId") REFERENCES "BusinessLocation"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PresenceChallenge" ADD CONSTRAINT "PresenceChallenge_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PresenceSession" ADD CONSTRAINT "PresenceSession_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PresenceSession" ADD CONSTRAINT "PresenceSession_businessProfileId_fkey" FOREIGN KEY ("businessProfileId") REFERENCES "BusinessProfile"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PresenceSession" ADD CONSTRAINT "PresenceSession_locationId_fkey" FOREIGN KEY ("locationId") REFERENCES "BusinessLocation"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PresencePreference" ADD CONSTRAINT "PresencePreference_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PresenceEvent" ADD CONSTRAINT "PresenceEvent_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- A live beacon key is unique across the platform; a retired key may be
-- registered again.
CREATE UNIQUE INDEX "PresenceBeacon_live_beaconKey_key" ON "PresenceBeacon"("beaconKey") WHERE "retiredAt" IS NULL;

-- An iBeacon row carries a UUID and major/minor; an Eddystone-UID row a
-- namespace and an instance; never both.
ALTER TABLE "PresenceBeacon" ADD CONSTRAINT "ck_presencebeacon_frame" CHECK (
  ("frameType" = 'IBEACON'
    AND "ibeaconUuid" IS NOT NULL AND "major" IS NOT NULL AND "minor" IS NOT NULL
    AND "ibeaconUuid" ~ '^[0-9a-f]{32}$'
    AND "major" BETWEEN 0 AND 65535 AND "minor" BETWEEN 0 AND 65535
    AND "eddystoneNamespace" IS NULL AND "eddystoneInstance" IS NULL)
  OR ("frameType" = 'EDDYSTONE_UID'
    AND "eddystoneNamespace" IS NOT NULL AND "eddystoneInstance" IS NOT NULL
    AND "eddystoneNamespace" ~ '^[0-9a-f]{20}$' AND "eddystoneInstance" ~ '^[0-9a-f]{12}$'
    AND "ibeaconUuid" IS NULL AND "major" IS NULL AND "minor" IS NULL)
);

ALTER TABLE "PresenceSession" ADD CONSTRAINT "ck_presencesession_role" CHECK ("role" IN ('CUSTOMER', 'STAFF'));

ALTER TABLE "PresenceSession" ADD CONSTRAINT "ck_presencesession_method" CHECK ("method" IN ('BEACON', 'VENUE_SIGNAL', 'GPS'));
