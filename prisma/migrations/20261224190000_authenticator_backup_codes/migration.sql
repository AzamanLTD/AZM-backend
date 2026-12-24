-- Backup codes for the authenticator: one row for each account that has made
-- them. One new table; no existing table is altered, locked or copied. A row
-- holds only digests of the codes, and "digests" keeps the unused ones.
-- Until this has run, backup codes can be neither made nor used; signing in
-- with an authenticator code does not read the table.
SET lock_timeout = '5s';

BEGIN;

CREATE TABLE "AuthenticatorBackupCodes" (
  "userId" INTEGER NOT NULL,
  "salt" TEXT NOT NULL,
  "secretDigest" TEXT NOT NULL,
  "digests" TEXT[],
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "AuthenticatorBackupCodes_pkey" PRIMARY KEY ("userId")
);

COMMIT;
