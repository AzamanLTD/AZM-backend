-- How far each member has read each group chat. One new table: no existing table
-- is altered and nothing is backfilled, so a member has no mark until their app
-- next sends one. Apply this before starting the server that uses it.
-- "lastReadMsgId" is not a foreign key, because disappearing messages are
-- deleted; "lastReadMsgAt" is that message's "createdAt", in the same type.
-- The foreign keys take a short lock on "GroupChat" and "User"; if it is not
-- free within five seconds the migration stops and can be run again.
SET lock_timeout = '5s';

BEGIN;

CREATE TABLE "GroupReadCursor" (
  "groupId" TEXT NOT NULL,
  "userId" INTEGER NOT NULL,
  "lastReadMsgId" TEXT NOT NULL,
  "lastReadMsgAt" TIMESTAMP(3) NOT NULL,
  "lastReadAt" TIMESTAMPTZ(3) NOT NULL,
  CONSTRAINT "GroupReadCursor_pkey" PRIMARY KEY ("groupId", "userId"),
  CONSTRAINT "GroupReadCursor_groupId_fkey" FOREIGN KEY ("groupId")
    REFERENCES "GroupChat"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "GroupReadCursor_userId_fkey" FOREIGN KEY ("userId")
    REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "GroupReadCursor_userId_idx" ON "GroupReadCursor"("userId");

COMMIT;
