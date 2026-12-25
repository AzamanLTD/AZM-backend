-- What the books have no place for beside an expense written by hand: who wrote
-- it, a private sealed photograph of the paper, and the id that makes a second
-- try the same expense. Additive only; no row of the books changes.
SET lock_timeout = '5s';

BEGIN;

CREATE TABLE "BusinessExpenseNote" (
    "entryId" TEXT NOT NULL,
    "businessProfileId" TEXT NOT NULL,
    "localId" VARCHAR(64) NOT NULL,
    "writtenBy" INTEGER,
    "sealedImage" TEXT,
    "photoBy" INTEGER,
    "photoAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "BusinessExpenseNote_pkey" PRIMARY KEY ("entryId"),
    CONSTRAINT "BusinessExpenseNote_entryId_fkey" FOREIGN KEY ("entryId") REFERENCES "BusinessLedgerEntry"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "BusinessExpenseNote_businessProfileId_localId_key" ON "BusinessExpenseNote"("businessProfileId", "localId");

COMMIT;
