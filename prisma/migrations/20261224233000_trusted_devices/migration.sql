-- Phones that may sign in to an account with its PIN. One new table; no existing
-- table is altered, locked or copied. The phone's secret is kept as a digest.
SET lock_timeout = '5s';

BEGIN;

CREATE TABLE "TrustedDevice" (
  "id" TEXT NOT NULL,
  "userId" INTEGER NOT NULL,
  "secretDigest" TEXT NOT NULL,
  "passwordDigest" TEXT NOT NULL,
  "session" TEXT,
  "wrongPins" INTEGER NOT NULL DEFAULT 0,
  "userAgent" TEXT,
  "ipAddress" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "lastUsedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "TrustedDevice_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "TrustedDevice_secretDigest_key" ON "TrustedDevice"("secretDigest");
CREATE INDEX "TrustedDevice_userId_session_idx" ON "TrustedDevice"("userId", "session");

COMMIT;
