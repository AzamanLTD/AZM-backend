ALTER TABLE "Story" ADD COLUMN "eventCapacity" INTEGER,
    ADD CONSTRAINT "Story_event_capacity" CHECK ("eventCapacity" IS NULL OR
        ("eventStartsAt" IS NOT NULL AND "eventEndsAt" IS NOT NULL AND "eventCapacity" BETWEEN 1 AND 100000));

CREATE TABLE "StayEventRsvp" (
    "storyId" INTEGER NOT NULL REFERENCES "Story"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "userId" INTEGER NOT NULL REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY ("storyId", "userId")
);
CREATE INDEX "StayEventRsvp_userId_createdAt_idx" ON "StayEventRsvp"("userId", "createdAt");
