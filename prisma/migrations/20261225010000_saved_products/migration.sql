-- Products a person saved to look at again. One new table; no existing table is
-- altered. A row goes with the person and with the product.
-- Apply this before starting the server that uses it.
-- The foreign keys take a short lock on "User" and "BusinessProduct"; if one is
-- not free within five seconds the migration stops and can be run again.
SET lock_timeout = '5s';

BEGIN;

CREATE TABLE "SavedProduct" (
  "userId" INTEGER NOT NULL,
  "productId" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "SavedProduct_pkey" PRIMARY KEY ("userId", "productId"),
  CONSTRAINT "SavedProduct_userId_fkey" FOREIGN KEY ("userId")
    REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "SavedProduct_productId_fkey" FOREIGN KEY ("productId")
    REFERENCES "BusinessProduct"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "SavedProduct_userId_createdAt_idx" ON "SavedProduct"("userId", "createdAt" DESC);
CREATE INDEX "SavedProduct_productId_idx" ON "SavedProduct"("productId");

COMMIT;
