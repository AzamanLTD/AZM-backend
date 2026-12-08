// infra/lib/chatPreferenceDdl.js
// =============================================================================
// Chat mute and archive (2026-12-08).
//
// In the app's chat list a person swipes a conversation to mute it or archive
// it. Both are that person's own choice and change nothing for anyone else.
// This adds one table:
//
//   • "ChatPreference": one row per person per conversation, a direct chat
//     ("friendshipId") or a group chat ("groupId"), with "mutedAt" and
//     "archivedAt". Unique per (userId, friendshipId) and (userId, groupId);
//     foreign keys to User, Friendship and GroupChat, all ON DELETE CASCADE;
//     and the CHECK ck_chatpreference_one_conversation: exactly one of
//     "friendshipId" / "groupId" is set (Prisma cannot declare it).
//
// Applied by infra/install-business-os-overlay.js, which runs in the release
// chain AND at every boot (src/boot/businessOS.js). The table is new, so it is
// created with IF NOT EXISTS. Each foreign key takes a lock on the table it
// points at (User, Friendship, GroupChat), so like sharedBillDdl.js each one
// reads the catalogue first: a converged database takes no lock, and a step
// that does add one waits at most LOCK_TIMEOUT.
//
// Names match what `prisma db push` gives the same schema, so the two paths
// converge. Same DDL as prisma/migrations/20261208100000_chat_preferences.
// =============================================================================
'use strict';

const { LOCK_TIMEOUT } = require('./walkInTabDdl');

const LIMIT_LOCK_WAIT = `PERFORM set_config('lock_timeout', '${LOCK_TIMEOUT}', true);`;

const constraintMissing = (table, name) => `NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint c
        JOIN pg_catalog.pg_class t ON t.oid = c.conrelid
        JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
        WHERE n.nspname = current_schema() AND t.relname = '${table}' AND c.conname = '${name}')`;

// A foreign key locks the table it references: catalogue first, bounded wait.
const addForeignKey = (name, column, refTable) => `DO $$ BEGIN
    IF ${constraintMissing('ChatPreference', name)} THEN
      ${LIMIT_LOCK_WAIT}
      ALTER TABLE "ChatPreference" ADD CONSTRAINT "${name}"
        FOREIGN KEY ("${column}") REFERENCES "${refTable}"("id") ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;
  END $$;`;

const CHAT_PREFERENCE_DDL = Object.freeze([
    `CREATE TABLE IF NOT EXISTS "ChatPreference" (
    "id" TEXT NOT NULL,
    "userId" INTEGER NOT NULL,
    "friendshipId" TEXT,
    "groupId" TEXT,
    "mutedAt" TIMESTAMP(3),
    "archivedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "ChatPreference_pkey" PRIMARY KEY ("id")
  );`,
    'CREATE INDEX IF NOT EXISTS "ChatPreference_userId_idx" ON "ChatPreference"("userId");',
    'CREATE UNIQUE INDEX IF NOT EXISTS "ChatPreference_userId_friendshipId_key" ON "ChatPreference"("userId", "friendshipId");',
    'CREATE UNIQUE INDEX IF NOT EXISTS "ChatPreference_userId_groupId_key" ON "ChatPreference"("userId", "groupId");',
    addForeignKey('ChatPreference_userId_fkey', 'userId', 'User'),
    addForeignKey('ChatPreference_friendshipId_fkey', 'friendshipId', 'Friendship'),
    addForeignKey('ChatPreference_groupId_fkey', 'groupId', 'GroupChat'),
    // Exactly one conversation per row. On the new table only (no lock elsewhere).
    `DO $$ BEGIN
    IF ${constraintMissing('ChatPreference', 'ck_chatpreference_one_conversation')} THEN
      ALTER TABLE "ChatPreference" ADD CONSTRAINT "ck_chatpreference_one_conversation"
        CHECK (("friendshipId" IS NULL) <> ("groupId" IS NULL));
    END IF;
  END $$;`,
]);

module.exports = { CHAT_PREFERENCE_DDL };
