-- When a message (to support too), a story, a highlight or a picture of a person or
-- a group goes, or is changed, the file it showed is put on a list. The server then takes the
-- file out of the picture store, unless something else still shows it
-- (services/storedFiles.js). Written by the database, so no way of deleting,
-- a cascade included, can forget the file.
SET lock_timeout = '5s';

BEGIN;

CREATE TABLE "FileLeftover" (
  "address" TEXT NOT NULL,
  "since" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "tries" INTEGER NOT NULL DEFAULT 0,
  CONSTRAINT "FileLeftover_pkey" PRIMARY KEY ("address")
);
CREATE INDEX "FileLeftover_since_idx" ON "FileLeftover"("since");

-- "Does anything still show this file?" is asked by the address.
CREATE INDEX "Message_mediaUrl_idx" ON "Message" USING HASH ("mediaUrl");
CREATE INDEX "DirectMessage_mediaUrl_idx" ON "DirectMessage" USING HASH ("mediaUrl");
CREATE INDEX "GroupMessage_mediaUrl_idx" ON "GroupMessage" USING HASH ("mediaUrl");
CREATE INDEX "User_profilePictureUrl_idx" ON "User" USING HASH ("profilePictureUrl");
-- The words of a deleted message are blanked a day later.
CREATE INDEX "DirectMessage_deletedAt_idx" ON "DirectMessage"("deletedAt");
CREATE INDEX "GroupMessage_deletedAt_idx" ON "GroupMessage"("deletedAt");

-- The argument names the column that holds the address.
CREATE OR REPLACE FUNCTION azm_file_left() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE before_ TEXT := to_jsonb(OLD) ->> TG_ARGV[0];
BEGIN
  IF before_ IS NULL OR before_ NOT LIKE 'https://res.cloudinary.com/%' OR length(before_) > 2048 THEN
    RETURN NULL;
  END IF;
  IF TG_OP = 'UPDATE' AND to_jsonb(NEW) ->> TG_ARGV[0] IS NOT DISTINCT FROM before_ THEN
    RETURN NULL;
  END IF;
  INSERT INTO "FileLeftover" ("address", "since") VALUES (before_, timezone('UTC', now()))
  ON CONFLICT ("address") DO UPDATE SET "since" = EXCLUDED."since", "tries" = 0;
  RETURN NULL;
END;
$$;

CREATE OR REPLACE TRIGGER azm_file_left AFTER DELETE OR UPDATE OF "mediaUrl" ON "Message"
  FOR EACH ROW WHEN (OLD."mediaUrl" IS NOT NULL) EXECUTE FUNCTION azm_file_left('mediaUrl');
CREATE OR REPLACE TRIGGER azm_file_left AFTER DELETE OR UPDATE OF "mediaUrl" ON "DirectMessage"
  FOR EACH ROW WHEN (OLD."mediaUrl" IS NOT NULL) EXECUTE FUNCTION azm_file_left('mediaUrl');
CREATE OR REPLACE TRIGGER azm_file_left AFTER DELETE OR UPDATE OF "mediaUrl" ON "GroupMessage"
  FOR EACH ROW WHEN (OLD."mediaUrl" IS NOT NULL) EXECUTE FUNCTION azm_file_left('mediaUrl');
CREATE OR REPLACE TRIGGER azm_file_left AFTER DELETE OR UPDATE OF "mediaUrl" ON "TicketMessage"
  FOR EACH ROW WHEN (OLD."mediaUrl" IS NOT NULL) EXECUTE FUNCTION azm_file_left('mediaUrl');
CREATE OR REPLACE TRIGGER azm_file_left AFTER DELETE OR UPDATE OF "mediaUrl" ON "Story"
  FOR EACH ROW EXECUTE FUNCTION azm_file_left('mediaUrl');
CREATE OR REPLACE TRIGGER azm_file_left AFTER DELETE OR UPDATE OF "mediaUrl" ON "StoryHighlightItem"
  FOR EACH ROW EXECUTE FUNCTION azm_file_left('mediaUrl');
CREATE OR REPLACE TRIGGER azm_file_left AFTER DELETE OR UPDATE OF "coverUrl" ON "StoryHighlight"
  FOR EACH ROW WHEN (OLD."coverUrl" IS NOT NULL) EXECUTE FUNCTION azm_file_left('coverUrl');
CREATE OR REPLACE TRIGGER azm_file_left AFTER DELETE OR UPDATE OF "mediaUrl" ON "BusinessAdPost"
  FOR EACH ROW WHEN (OLD."mediaUrl" IS NOT NULL) EXECUTE FUNCTION azm_file_left('mediaUrl');
CREATE OR REPLACE TRIGGER azm_file_left AFTER DELETE OR UPDATE OF "profilePictureUrl" ON "User"
  FOR EACH ROW WHEN (OLD."profilePictureUrl" IS NOT NULL) EXECUTE FUNCTION azm_file_left('profilePictureUrl');
CREATE OR REPLACE TRIGGER azm_file_left AFTER DELETE OR UPDATE OF "avatarUrl" ON "GroupChat"
  FOR EACH ROW WHEN (OLD."avatarUrl" IS NOT NULL) EXECUTE FUNCTION azm_file_left('avatarUrl');
CREATE OR REPLACE TRIGGER azm_file_left AFTER DELETE OR UPDATE OF "imageUrl" ON "SupportMessage"
  FOR EACH ROW WHEN (OLD."imageUrl" IS NOT NULL) EXECUTE FUNCTION azm_file_left('imageUrl');

COMMIT;
