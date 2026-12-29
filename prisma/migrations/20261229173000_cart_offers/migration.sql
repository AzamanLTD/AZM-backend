-- Apply before enabling negotiated carts. Existing messages and orders are unchanged.
CREATE TABLE "CartOffer" (
  "id" TEXT PRIMARY KEY,
  "businessProfileId" TEXT NOT NULL,
  "customerId" INTEGER NOT NULL,
  "conversationId" TEXT NOT NULL,
  "messageId" TEXT NOT NULL UNIQUE,
  "signature" TEXT NOT NULL,
  "items" JSONB NOT NULL,
  "subtotalGhs" DECIMAL(20,2) NOT NULL,
  "totalGhs" DECIMAL(20,2) NOT NULL,
  "offeredTotalGhs" DECIMAL(20,2),
  "offeredById" INTEGER,
  "offeredAt" TIMESTAMP(3),
  "expiresAt" TIMESTAMP(3) NOT NULL,
  "orderId" TEXT UNIQUE,
  "consumedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CHECK ("totalGhs" > 0 AND "subtotalGhs" >= "totalGhs"),
  CHECK ("offeredTotalGhs" IS NULL OR ("offeredTotalGhs" > 0 AND "offeredTotalGhs" < "totalGhs")),
  CHECK (("offeredTotalGhs" IS NULL) = ("offeredById" IS NULL) AND ("offeredAt" IS NULL) = ("offeredById" IS NULL)),
  CHECK (("consumedAt" IS NULL) = ("orderId" IS NULL) AND ("orderId" IS NULL OR "offeredById" IS NOT NULL))
);
CREATE INDEX "CartOffer_businessProfileId_customerId_createdAt_idx" ON "CartOffer" ("businessProfileId", "customerId", "createdAt");
CREATE INDEX "CartOffer_expiresAt_idx" ON "CartOffer" ("expiresAt");
