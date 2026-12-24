-- What a person did with things for sale: one row per person and thing, counted
-- up, and the names of the batches already counted. Two new tables, and one new
-- choice ("Picks for you", on unless switched off). Nothing is copied.
-- Apply this before starting the server that uses it.
CREATE TABLE IF NOT EXISTS "ItemInterest" (
  "userId" INTEGER NOT NULL,
  "productId" TEXT NOT NULL,
  "businessProfileId" TEXT NOT NULL,
  "seenCount" INTEGER NOT NULL DEFAULT 0,
  "openedCount" INTEGER NOT NULL DEFAULT 0,
  "askedCount" INTEGER NOT NULL DEFAULT 0,
  "lastSeenAt" TIMESTAMP(3),
  "lastOpenedAt" TIMESTAMP(3),
  "lastAskedAt" TIMESTAMP(3),
  "savedAt" TIMESTAMP(3),
  "hiddenAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "ItemInterest_pkey" PRIMARY KEY ("userId", "productId"),
  CONSTRAINT "ItemInterest_userId_fkey" FOREIGN KEY ("userId")
    REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "ItemInterest_productId_fkey" FOREIGN KEY ("productId")
    REFERENCES "BusinessProduct"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX IF NOT EXISTS "ItemInterest_userId_updatedAt_idx" ON "ItemInterest"("userId", "updatedAt" DESC);
CREATE INDEX IF NOT EXISTS "ItemInterest_updatedAt_idx" ON "ItemInterest"("updatedAt");
CREATE INDEX IF NOT EXISTS "ItemInterest_productId_idx" ON "ItemInterest"("productId");

CREATE TABLE IF NOT EXISTS "ItemSignalBatch" (
  "userId" INTEGER NOT NULL,
  "batchId" VARCHAR(64) NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ItemSignalBatch_pkey" PRIMARY KEY ("userId", "batchId"),
  CONSTRAINT "ItemSignalBatch_userId_fkey" FOREIGN KEY ("userId")
    REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX IF NOT EXISTS "ItemSignalBatch_createdAt_idx" ON "ItemSignalBatch"("createdAt");

ALTER TABLE "PrivacyChoice" ADD COLUMN IF NOT EXISTS "personalFeed" BOOLEAN NOT NULL DEFAULT true;
