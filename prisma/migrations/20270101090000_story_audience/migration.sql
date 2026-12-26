-- A personal story may be for close friends only, and one friend's stories may
-- be muted. Additive only: three empty columns. Empty means as before.
SET lock_timeout = '5s';

BEGIN;

ALTER TABLE "Story" ADD COLUMN "audience" TEXT;
ALTER TABLE "StoryHighlightItem" ADD COLUMN "audience" TEXT;
ALTER TABLE "ChatPreference" ADD COLUMN "storiesMutedAt" TIMESTAMP(3);

COMMIT;
