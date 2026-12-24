-- A chat message sent twice with the same localId is stored once. One nullable
-- column and one unique index on each of the four message tables. "localId" is
-- not made unique itself: apps have repeated it before, so old rows may too.
-- Every existing row keeps NULL, NULLs never collide, and nothing is copied.
-- Apply this before starting the server that uses it.
-- Adding the columns rewrites nothing. Building the indexes reads each table
-- once and makes new messages wait until it is done. If a table is not free
-- within five seconds the migration stops and can be run again.
SET lock_timeout = '5s';

BEGIN;

ALTER TABLE "DirectMessage" ADD COLUMN "sendOnceId" TEXT;
ALTER TABLE "GroupMessage" ADD COLUMN "sendOnceId" TEXT;
ALTER TABLE "Message" ADD COLUMN "sendOnceId" TEXT;
ALTER TABLE "TicketMessage" ADD COLUMN "sendOnceId" TEXT;

CREATE UNIQUE INDEX "DirectMessage_friendshipId_senderId_sendOnceId_key" ON "DirectMessage"("friendshipId", "senderId", "sendOnceId");
CREATE UNIQUE INDEX "GroupMessage_groupId_senderId_sendOnceId_key" ON "GroupMessage"("groupId", "senderId", "sendOnceId");
CREATE UNIQUE INDEX "Message_conversationId_senderId_sendOnceId_key" ON "Message"("conversationId", "senderId", "sendOnceId");
CREATE UNIQUE INDEX "TicketMessage_ticketId_senderId_sendOnceId_key" ON "TicketMessage"("ticketId", "senderId", "sendOnceId");

COMMIT;
