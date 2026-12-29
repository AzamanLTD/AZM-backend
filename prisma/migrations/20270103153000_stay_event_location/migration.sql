-- Existing events keep their linked hotel's address until the organiser supplies a venue.
ALTER TABLE "Story"
    ADD COLUMN "eventLocation" VARCHAR(120),
    ADD CONSTRAINT "Story_event_location" CHECK (
        "eventLocation" IS NULL OR (
            "eventStartsAt" IS NOT NULL AND "eventEndsAt" IS NOT NULL AND
            "businessProfileId" IS NOT NULL AND
            "eventLocation" = btrim("eventLocation") AND
            length("eventLocation") > 0 AND
            "eventLocation" !~ '[[:cntrl:]]'
        )
    );
