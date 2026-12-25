-- Password resets that were asked for. One new table; no existing table is
-- altered, locked or copied. Links and texted codes are kept as digests only.
-- Until this has run nobody can reset a password; signing in does not read it.
SET lock_timeout = '5s';

BEGIN;

CREATE TABLE "PasswordReset" (
  "id" TEXT NOT NULL,
  "userId" INTEGER NOT NULL,
  "channel" TEXT NOT NULL,
  "codeDigest" TEXT,
  "sentToDigest" TEXT NOT NULL,
  "tokenVersion" INTEGER NOT NULL,
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "PasswordReset_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "PasswordReset_userId_createdAt_idx" ON "PasswordReset"("userId", "createdAt");

COMMIT;
