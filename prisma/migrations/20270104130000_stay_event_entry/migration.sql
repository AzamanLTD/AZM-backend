-- Only the digest of a short-lived pass is kept. A redeemed RSVP can
-- never simultaneously carry a usable code.
ALTER TABLE "StayEventRsvp"
    ADD COLUMN "entryDigest" TEXT,
    ADD COLUMN "entryExpiresAt" TIMESTAMP(3),
    ADD COLUMN "admittedAt" TIMESTAMP(3),
    ADD CONSTRAINT "StayEventRsvp_entry" CHECK (
        ("entryDigest" IS NULL AND "entryExpiresAt" IS NULL) OR
        ("entryDigest" IS NOT NULL AND "entryExpiresAt" IS NOT NULL AND "admittedAt" IS NULL)
    );

CREATE UNIQUE INDEX "StayEventRsvp_entryDigest_key" ON "StayEventRsvp" ("entryDigest");
