-- Apply before the server update. Older orders may already have shown payment details.
ALTER TABLE "BusinessOrder" ADD COLUMN "awaitingShop" BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN "shopAcceptedAt" timestamptz(3),
  ADD CONSTRAINT "shop_acceptance_state" CHECK (NOT "awaitingShop" OR "shopAcceptedAt" IS NULL);
