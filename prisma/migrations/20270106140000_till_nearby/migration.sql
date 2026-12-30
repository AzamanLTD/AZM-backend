-- Store only the short-lived permission and its single pending request.
-- No copy or index of the shopper's Azaman number is needed.
CREATE TABLE "TillNearby" (
    "sessionId" TEXT PRIMARY KEY REFERENCES "PresenceSession"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,
    "basketId" TEXT REFERENCES "TillBasket"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "TillNearby_basketId_key" ON "TillNearby" ("basketId");
CREATE INDEX "TillNearby_expiresAt_idx" ON "TillNearby" ("expiresAt");
