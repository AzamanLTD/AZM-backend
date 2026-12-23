-- Private message stars. One new table: no existing table is altered.
-- Nothing is copied from the "isStarred" columns of "DirectMessage",
-- "GroupMessage" and "Message": that flag was shared by everyone in a chat and
-- does not say who starred, so nobody starts with a star. The columns stay.
-- Apply this before starting the server that uses it.
-- The foreign keys take a short lock on "User" and the three message tables; if
-- one is not free within five seconds the migration stops and can be run again.
SET lock_timeout = '5s';

BEGIN;

CREATE TABLE "MessageStar" (
  "id" TEXT NOT NULL,
  "userId" INTEGER NOT NULL,
  "directMessageId" TEXT,
  "groupMessageId" TEXT,
  "tradeMessageId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "MessageStar_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "ck_messagestar_one_message"
    CHECK (num_nonnulls("directMessageId", "groupMessageId", "tradeMessageId") = 1),
  CONSTRAINT "MessageStar_userId_fkey" FOREIGN KEY ("userId")
    REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "MessageStar_directMessageId_fkey" FOREIGN KEY ("directMessageId")
    REFERENCES "DirectMessage"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "MessageStar_groupMessageId_fkey" FOREIGN KEY ("groupMessageId")
    REFERENCES "GroupMessage"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "MessageStar_tradeMessageId_fkey" FOREIGN KEY ("tradeMessageId")
    REFERENCES "Message"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "MessageStar_directMessageId_userId_key" ON "MessageStar"("directMessageId", "userId");
CREATE UNIQUE INDEX "MessageStar_groupMessageId_userId_key" ON "MessageStar"("groupMessageId", "userId");
CREATE UNIQUE INDEX "MessageStar_tradeMessageId_userId_key" ON "MessageStar"("tradeMessageId", "userId");
CREATE INDEX "MessageStar_userId_idx" ON "MessageStar"("userId");

COMMIT;
