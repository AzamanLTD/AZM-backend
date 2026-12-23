-- Owner-applied, additive only. No wallet, ledger or provider tables are touched.
CREATE TABLE "ExternalReceivingMethod" (
  "ownerId" INTEGER PRIMARY KEY REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "revision" TEXT NOT NULL UNIQUE,
  "details" TEXT NOT NULL,
  "updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE "ExternalPayment" (
  "id" TEXT PRIMARY KEY,
  "sequence" BIGSERIAL NOT NULL UNIQUE,
  "friendshipId" TEXT NOT NULL REFERENCES "Friendship"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "creatorId" INTEGER NOT NULL,
  "requestId" TEXT NOT NULL,
  "version" INTEGER NOT NULL CHECK ("version" BETWEEN 1 AND 3),
  "payload" TEXT,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE ("creatorId", "requestId")
);
CREATE INDEX "ExternalPayment_friendshipId_sequence_idx" ON "ExternalPayment" ("friendshipId", "sequence");
CREATE TABLE "ExternalPaymentEvent" (
  "recordId" TEXT NOT NULL REFERENCES "ExternalPayment"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "version" INTEGER NOT NULL,
  "actorId" INTEGER NOT NULL,
  "status" TEXT NOT NULL,
  "friendshipId" TEXT NOT NULL,
  "figures" TEXT NOT NULL,
  "receipt" TEXT,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY ("recordId", "version"),
  CHECK ("version" = 2 OR "receipt" IS NULL),
  CHECK (("version" = 1 AND "status" = 'AWAITING_PROOF') OR
         ("version" = 2 AND "status" = 'AWAITING_RECIPIENT') OR
         ("version" = 3 AND "status" IN ('DISPUTED','RECIPIENT_CONFIRMED')))
);
CREATE INDEX "ExternalPaymentEvent_actorId_version_createdAt_idx" ON "ExternalPaymentEvent" ("actorId", version, "createdAt");
CREATE INDEX "ExternalPaymentEvent_friendshipId_idx" ON "ExternalPaymentEvent" ("friendshipId");
