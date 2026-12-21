-- Private one-to-one messages between two people who work at the same business.
-- One new table. No existing table is altered or backfilled. The foreign keys
-- take a short lock on "User" and "BusinessProfile"; if it is not free within
-- five seconds the migration stops with nothing changed and can be run again.
SET lock_timeout = '5s';

CREATE TABLE "BusinessTeamMessage" (
  "id" TEXT NOT NULL,
  "businessProfileId" TEXT NOT NULL,
  "senderId" INTEGER NOT NULL,
  "recipientId" INTEGER NOT NULL,
  "requestId" VARCHAR(100) NOT NULL,
  "text" VARCHAR(1000) NOT NULL,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "BusinessTeamMessage_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "BusinessTeamMessage_two_people" CHECK ("senderId" <> "recipientId"),
  CONSTRAINT "BusinessTeamMessage_businessProfileId_fkey" FOREIGN KEY ("businessProfileId")
    REFERENCES "BusinessProfile"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "BusinessTeamMessage_senderId_fkey" FOREIGN KEY ("senderId")
    REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "BusinessTeamMessage_recipientId_fkey" FOREIGN KEY ("recipientId")
    REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "BusinessTeamMessage_senderId_requestId_key"
  ON "BusinessTeamMessage"("senderId", "requestId");
CREATE INDEX "BusinessTeamMessage_businessProfileId_senderId_recipientId__idx"
  ON "BusinessTeamMessage"("businessProfileId", "senderId", "recipientId", "createdAt");
CREATE INDEX "BusinessTeamMessage_businessProfileId_recipientId_createdAt_idx"
  ON "BusinessTeamMessage"("businessProfileId", "recipientId", "createdAt");
