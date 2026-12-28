ALTER TABLE "Story"
    ADD COLUMN "eventStartsAt" TIMESTAMP(3),
    ADD COLUMN "eventEndsAt" TIMESTAMP(3),
    ADD CONSTRAINT "Story_event_dates" CHECK (
        ("eventStartsAt" IS NULL AND "eventEndsAt" IS NULL) OR
        ("eventStartsAt" IS NOT NULL AND "eventEndsAt" IS NOT NULL AND
         "businessProfileId" IS NOT NULL AND "eventEndsAt" > "eventStartsAt" AND
         "expiresAt" = "eventEndsAt")
    );
