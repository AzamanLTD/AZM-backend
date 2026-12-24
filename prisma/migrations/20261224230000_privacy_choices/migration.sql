-- Who may see and reach a person: one row per person who chose something. One
-- new type and one new table: no existing table is altered and nothing is
-- copied. Someone without a row has the defaults written here.
-- Apply this before starting the server that uses it.
-- The foreign key takes a short lock on "User"; if it is not free within five
-- seconds the migration stops and can be run again.
SET lock_timeout = '5s';

BEGIN;

CREATE TYPE "PrivacyAudience" AS ENUM ('EVERYONE', 'FRIENDS_OF_FRIENDS', 'FRIENDS', 'CLOSE_FRIENDS', 'NOBODY');

CREATE TABLE "PrivacyChoice" (
  "userId" INTEGER NOT NULL,
  "lastSeen" "PrivacyAudience" NOT NULL DEFAULT 'FRIENDS',
  "readMarks" BOOLEAN NOT NULL DEFAULT true,
  "friendRequests" "PrivacyAudience" NOT NULL DEFAULT 'EVERYONE',
  "groupAdds" "PrivacyAudience" NOT NULL DEFAULT 'EVERYONE',
  "stories" "PrivacyAudience" NOT NULL DEFAULT 'FRIENDS',
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "PrivacyChoice_pkey" PRIMARY KEY ("userId"),
  CONSTRAINT "PrivacyChoice_userId_fkey" FOREIGN KEY ("userId")
    REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

COMMIT;
