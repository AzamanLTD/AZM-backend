-- What the Shop and Eat feeds rank by. Three new tables; no existing table is
-- altered and nothing is copied. The first two are figures worked out in the
-- background and can be emptied at any time; the third holds the feeds people
-- have open, for a day.
CREATE TABLE IF NOT EXISTS "ItemFigures" (
  "productId" TEXT NOT NULL,
  "businessProfileId" TEXT NOT NULL,
  "category" TEXT NOT NULL,
  "subcategory" TEXT,
  "locationId" TEXT,
  "seenBy" INTEGER NOT NULL,
  "openedBy" INTEGER NOT NULL,
  "savedBy" INTEGER NOT NULL,
  "boughtBy" INTEGER NOT NULL,
  "hasPicture" BOOLEAN NOT NULL,
  "listedAt" TIMESTAMP(3) NOT NULL,
  "shopSince" TIMESTAMP(3) NOT NULL,
  "dice" DOUBLE PRECISION NOT NULL,
  "popularity" DOUBLE PRECISION NOT NULL,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "ItemFigures_pkey" PRIMARY KEY ("productId"),
  CONSTRAINT "ItemFigures_productId_fkey" FOREIGN KEY ("productId")
    REFERENCES "BusinessProduct"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX IF NOT EXISTS "ItemFigures_category_popularity_idx" ON "ItemFigures"("category", "popularity" DESC);
CREATE INDEX IF NOT EXISTS "ItemFigures_category_subcategory_popularity_idx" ON "ItemFigures"("category", "subcategory", "popularity" DESC);
CREATE INDEX IF NOT EXISTS "ItemFigures_category_listedAt_idx" ON "ItemFigures"("category", "listedAt" DESC);
CREATE INDEX IF NOT EXISTS "ItemFigures_category_dice_idx" ON "ItemFigures"("category", "dice");
CREATE INDEX IF NOT EXISTS "ItemFigures_businessProfileId_popularity_idx" ON "ItemFigures"("businessProfileId", "popularity" DESC);

CREATE TABLE IF NOT EXISTS "ItemPair" (
  "productId" TEXT NOT NULL,
  "otherId" TEXT NOT NULL,
  "score" DOUBLE PRECISION NOT NULL,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "ItemPair_pkey" PRIMARY KEY ("productId", "otherId"),
  CONSTRAINT "ItemPair_productId_fkey" FOREIGN KEY ("productId")
    REFERENCES "BusinessProduct"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "ItemPair_otherId_fkey" FOREIGN KEY ("otherId")
    REFERENCES "BusinessProduct"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX IF NOT EXISTS "ItemPair_otherId_idx" ON "ItemPair"("otherId");

CREATE TABLE IF NOT EXISTS "BrowseSession" (
  "id" VARCHAR(64) NOT NULL,
  "userId" INTEGER,
  "view" VARCHAR(32) NOT NULL,
  "ranked" JSONB NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "BrowseSession_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "BrowseSession_userId_fkey" FOREIGN KEY ("userId")
    REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX IF NOT EXISTS "BrowseSession_userId_idx" ON "BrowseSession"("userId");
CREATE INDEX IF NOT EXISTS "BrowseSession_expiresAt_idx" ON "BrowseSession"("expiresAt");
