-- Whether the giver of staff feedback asked not to be named. The service used
-- to accept the choice and drop it, so it is unknown for every row already
-- stored: those stay NULL, which readers treat as "do not name the giver".
-- No default and no backfill, so an unknown choice is never recorded as a
-- known one. Apply before the server that reads this column starts.
SET lock_timeout = '5s';

ALTER TABLE "EmployeeFeedback" ADD COLUMN "isAnonymous" BOOLEAN;
