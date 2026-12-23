-- The order retains its original line prices. Only an accepted revision
-- changes the amount payable. No funds or payment details live here.
CREATE TABLE "ShopOrderQuote" (
  "orderId" TEXT NOT NULL REFERENCES "BusinessOrder"(id),
  version INTEGER NOT NULL CHECK (version > 0),
  owner INTEGER NOT NULL,
  buyer INTEGER NOT NULL,
  outlet TEXT NOT NULL REFERENCES "BusinessLocation"(id),
  original NUMERIC(20,2) NOT NULL,
  total NUMERIC(20,2) NOT NULL CHECK (total > 0 AND total < original),
  created TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "expiresAt" TIMESTAMPTZ(3) NOT NULL CHECK ("expiresAt" > created),
  decision TEXT,
  "decidedAt" TIMESTAMPTZ(3),
  CHECK ((decision IS NULL AND "decidedAt" IS NULL) OR
    (decision IS NOT NULL AND decision IN ('ACCEPTED','DECLINED','SUPERSEDED') AND "decidedAt" IS NOT NULL)),
  PRIMARY KEY ("orderId",version)
);
CREATE UNIQUE INDEX "ShopOrderQuote_single_open" ON "ShopOrderQuote"("orderId")
  WHERE decision IS NULL OR decision='ACCEPTED';
