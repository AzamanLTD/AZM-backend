-- The Dev badge beside a person's name. One new table: no existing table is
-- altered and nothing is copied. The Admin badge is worked out from the account
-- and is not stored.
-- Apply this before starting the server that uses it.
-- The foreign keys take a short lock on "User"; if it is not free within five
-- seconds the migration stops and can be run again.
SET lock_timeout = '5s';

BEGIN;

CREATE TABLE "DevBadge" (
  "userId" INTEGER NOT NULL,
  "givenById" INTEGER,
  "givenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "DevBadge_pkey" PRIMARY KEY ("userId"),
  CONSTRAINT "DevBadge_userId_fkey" FOREIGN KEY ("userId")
    REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "DevBadge_givenById_fkey" FOREIGN KEY ("givenById")
    REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE INDEX "DevBadge_givenById_idx" ON "DevBadge"("givenById");

COMMIT;
