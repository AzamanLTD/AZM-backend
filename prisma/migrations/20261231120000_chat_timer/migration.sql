-- The disappearing timer belongs to the chat, for everybody in it.
-- Additive only: one empty column on each kind of chat.
SET lock_timeout = '5s';

BEGIN;

ALTER TABLE "Friendship" ADD COLUMN "disappearAfterSeconds" INTEGER;
ALTER TABLE "GroupChat" ADD COLUMN "disappearAfterSeconds" INTEGER;

COMMIT;
