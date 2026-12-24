-- How many times someone may guess a PIN or an authenticator code, counted in
-- PostgreSQL when no Redis is configured. One new table: no existing table is
-- altered, locked or copied. Until this has run, the server refuses to check a
-- PIN for app unlock, as it does today without Redis; nothing else depends on it.
SET lock_timeout = '5s';

BEGIN;

CREATE TABLE "AttemptLimit" (
  "key" TEXT NOT NULL,
  "attempts" INTEGER NOT NULL,
  "windowEndsAt" TIMESTAMPTZ(3) NOT NULL,
  CONSTRAINT "AttemptLimit_pkey" PRIMARY KEY ("key")
);

COMMIT;
