-- How many stories that sell something a business has posted on one day in
-- Accra. One new table; no existing table is altered. The number is kept by
-- itself, so a story that is deleted or has expired still counts for its day.
-- Apply this before starting the server that uses it.
-- The foreign key takes a short lock on "BusinessProfile"; if it is not free
-- within five seconds the migration stops and can be run again.
SET lock_timeout = '5s';

BEGIN;

CREATE TABLE "StorySellingDay" (
  "businessProfileId" TEXT NOT NULL,
  "day" DATE NOT NULL,
  "posted" INTEGER NOT NULL DEFAULT 0,
  CONSTRAINT "StorySellingDay_pkey" PRIMARY KEY ("businessProfileId", "day"),
  CONSTRAINT "ck_storysellingday_posted" CHECK ("posted" >= 0),
  CONSTRAINT "StorySellingDay_businessProfileId_fkey" FOREIGN KEY ("businessProfileId")
    REFERENCES "BusinessProfile"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

COMMIT;
