-- Texted codes kept in PostgreSQL when no Redis is configured. Two new tables:
-- no existing table is altered, locked or copied. "key" is a keyed digest of
-- what the code is for, so a row holds neither a phone number nor a code.
-- Until this has run, the server refuses to send or check codes, as it does
-- today without Redis; nothing else depends on it.
SET lock_timeout = '5s';

BEGIN;

CREATE TABLE "SmsCode" (
  "key" TEXT NOT NULL,
  "codeHash" TEXT,
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "maxAttempts" INTEGER NOT NULL,
  "expiresAt" TIMESTAMPTZ(3) NOT NULL,
  CONSTRAINT "SmsCode_pkey" PRIMARY KEY ("key")
);

CREATE TABLE "SmsCodeSendLimit" (
  "key" TEXT NOT NULL,
  "lastSentAt" TIMESTAMPTZ(3) NOT NULL,
  "windowEndsAt" TIMESTAMPTZ(3) NOT NULL,
  "sentInWindow" INTEGER NOT NULL,
  CONSTRAINT "SmsCodeSendLimit_pkey" PRIMARY KEY ("key")
);

COMMIT;
