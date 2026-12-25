-- What a till rings up, on the customer's own phone, and the receipt kept there.
-- Additive only: three new tables, no column of an existing one is touched.
--   * ShoppingCode: the short-lived code a person shows at a till. One each; only
--     its keyed digests are stored.
--   * TillBasket: a basket while it is being rung up, with a customer beside it.
--   * TillReceipt: the link of a finished till sale's receipt, and who keeps it.
SET lock_timeout = '5s';

BEGIN;

CREATE TABLE "ShoppingCode" (
    "userId" INTEGER NOT NULL,
    "codeHash" CHAR(64) NOT NULL,
    "tokenHash" CHAR(64) NOT NULL,
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,
    "usedAt" TIMESTAMPTZ(3),
    "basketId" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ShoppingCode_pkey" PRIMARY KEY ("userId")
);
CREATE UNIQUE INDEX "ShoppingCode_codeHash_key" ON "ShoppingCode"("codeHash");
CREATE UNIQUE INDEX "ShoppingCode_tokenHash_key" ON "ShoppingCode"("tokenHash");

CREATE TABLE "TillBasket" (
    "id" TEXT NOT NULL,
    "businessProfileId" TEXT NOT NULL,
    "locationId" TEXT,
    "cashierId" INTEGER NOT NULL,
    "customerId" INTEGER,
    "connectedBy" VARCHAR(8) NOT NULL,
    "status" VARCHAR(8) NOT NULL,
    "closedBy" VARCHAR(8),
    "revision" INTEGER NOT NULL DEFAULT 0,
    "basket" JSONB,
    "orderId" TEXT,
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,
    CONSTRAINT "TillBasket_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "TillBasket_status_check" CHECK ("status" IN ('ASKING', 'LIVE', 'DONE', 'CLOSED'))
);
CREATE UNIQUE INDEX "TillBasket_orderId_key" ON "TillBasket"("orderId");
CREATE INDEX "TillBasket_customerId_status_idx" ON "TillBasket"("customerId", "status");
CREATE INDEX "TillBasket_expiresAt_idx" ON "TillBasket"("expiresAt");

CREATE TABLE "TillReceipt" (
    "orderId" TEXT NOT NULL,
    "token" VARCHAR(40) NOT NULL,
    "customerId" INTEGER,
    "keptBy" VARCHAR(8),
    "keptAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "TillReceipt_pkey" PRIMARY KEY ("orderId"),
    CONSTRAINT "TillReceipt_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "BusinessOrder"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "TillReceipt_token_key" ON "TillReceipt"("token");
CREATE INDEX "TillReceipt_customerId_keptAt_idx" ON "TillReceipt"("customerId", "keptAt" DESC);

COMMIT;
