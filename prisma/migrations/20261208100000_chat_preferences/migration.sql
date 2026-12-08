-- Chat mute and archive (2026-12-08).
-- Same DDL as infra/lib/chatPreferenceDdl.js, which the business-os overlay applies
-- in the release chain and at boot. ck_chatpreference_one_conversation (exactly
-- one of friendshipId / groupId) is not in schema.prisma: Prisma cannot declare it.

CREATE TABLE IF NOT EXISTS "ChatPreference" (
    "id" TEXT NOT NULL,
    "userId" INTEGER NOT NULL,
    "friendshipId" TEXT,
    "groupId" TEXT,
    "mutedAt" TIMESTAMP(3),
    "archivedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "ChatPreference_pkey" PRIMARY KEY ("id")
  );

CREATE INDEX IF NOT EXISTS "ChatPreference_userId_idx" ON "ChatPreference"("userId");

CREATE UNIQUE INDEX IF NOT EXISTS "ChatPreference_userId_friendshipId_key" ON "ChatPreference"("userId", "friendshipId");

CREATE UNIQUE INDEX IF NOT EXISTS "ChatPreference_userId_groupId_key" ON "ChatPreference"("userId", "groupId");

DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint c
        JOIN pg_catalog.pg_class t ON t.oid = c.conrelid
        JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
        WHERE n.nspname = current_schema() AND t.relname = 'ChatPreference' AND c.conname = 'ChatPreference_userId_fkey') THEN
      PERFORM set_config('lock_timeout', '10s', true);
      ALTER TABLE "ChatPreference" ADD CONSTRAINT "ChatPreference_userId_fkey"
        FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;
  END $$;

DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint c
        JOIN pg_catalog.pg_class t ON t.oid = c.conrelid
        JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
        WHERE n.nspname = current_schema() AND t.relname = 'ChatPreference' AND c.conname = 'ChatPreference_friendshipId_fkey') THEN
      PERFORM set_config('lock_timeout', '10s', true);
      ALTER TABLE "ChatPreference" ADD CONSTRAINT "ChatPreference_friendshipId_fkey"
        FOREIGN KEY ("friendshipId") REFERENCES "Friendship"("id") ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;
  END $$;

DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint c
        JOIN pg_catalog.pg_class t ON t.oid = c.conrelid
        JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
        WHERE n.nspname = current_schema() AND t.relname = 'ChatPreference' AND c.conname = 'ChatPreference_groupId_fkey') THEN
      PERFORM set_config('lock_timeout', '10s', true);
      ALTER TABLE "ChatPreference" ADD CONSTRAINT "ChatPreference_groupId_fkey"
        FOREIGN KEY ("groupId") REFERENCES "GroupChat"("id") ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;
  END $$;

DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint c
        JOIN pg_catalog.pg_class t ON t.oid = c.conrelid
        JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
        WHERE n.nspname = current_schema() AND t.relname = 'ChatPreference' AND c.conname = 'ck_chatpreference_one_conversation') THEN
      ALTER TABLE "ChatPreference" ADD CONSTRAINT "ck_chatpreference_one_conversation"
        CHECK (("friendshipId" IS NULL) <> ("groupId" IS NULL));
    END IF;
  END $$;
