-- When the recipient said they had read a team message. Null is unread.
-- One nullable column without a default, so no row is rewritten and nothing is
-- backfilled: messages already stored count as unread until acknowledged.
-- If the table's lock is not free within five seconds the migration stops with
-- nothing changed and can be run again.
SET lock_timeout = '5s';

ALTER TABLE "BusinessTeamMessage" ADD COLUMN "readAt" TIMESTAMPTZ(3);
