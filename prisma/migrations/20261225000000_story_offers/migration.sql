-- What a shop sells from a story: one to five of its products, rooms or trips,
-- in the order the shop chose. One new table; no existing table is altered.
-- Only the ids are kept. The name, picture, price and stock are read when the
-- story is, so a story never shows an old price. A row goes with its story, and
-- with the product, room or trip it names.
-- Apply this before starting the server that uses it.
-- The foreign keys take a short lock on "Story", "BusinessProduct", "HotelRoom"
-- and "TransitTrip"; if one is not free within five seconds the migration stops
-- and can be run again.
SET lock_timeout = '5s';

BEGIN;

CREATE TABLE "StoryOffer" (
  "id" TEXT NOT NULL,
  "storyId" INTEGER NOT NULL,
  "position" INTEGER NOT NULL,
  "productId" TEXT,
  "roomId" TEXT,
  "tripId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "StoryOffer_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "ck_storyoffer_one_item" CHECK (num_nonnulls("productId", "roomId", "tripId") = 1),
  CONSTRAINT "ck_storyoffer_position" CHECK ("position" BETWEEN 0 AND 4),
  CONSTRAINT "StoryOffer_storyId_fkey" FOREIGN KEY ("storyId")
    REFERENCES "Story"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "StoryOffer_productId_fkey" FOREIGN KEY ("productId")
    REFERENCES "BusinessProduct"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "StoryOffer_roomId_fkey" FOREIGN KEY ("roomId")
    REFERENCES "HotelRoom"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "StoryOffer_tripId_fkey" FOREIGN KEY ("tripId")
    REFERENCES "TransitTrip"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "StoryOffer_storyId_position_key" ON "StoryOffer"("storyId", "position");
CREATE UNIQUE INDEX "StoryOffer_storyId_productId_key" ON "StoryOffer"("storyId", "productId");
CREATE UNIQUE INDEX "StoryOffer_storyId_roomId_key" ON "StoryOffer"("storyId", "roomId");
CREATE UNIQUE INDEX "StoryOffer_storyId_tripId_key" ON "StoryOffer"("storyId", "tripId");
CREATE INDEX "StoryOffer_productId_idx" ON "StoryOffer"("productId");
CREATE INDEX "StoryOffer_roomId_idx" ON "StoryOffer"("roomId");
CREATE INDEX "StoryOffer_tripId_idx" ON "StoryOffer"("tripId");

COMMIT;
