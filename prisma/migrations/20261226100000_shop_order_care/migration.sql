-- Looking after a shop order. Additive only; rows from before keep working.
--   * An order says which branch it is collected from, and what the person who
--     cancelled it wrote.
--   * ShopOrderStep: who moved it to which step and when, also back again.
--   * ShopOrderProblem: "something is wrong with this order", and the answer.
SET lock_timeout = '5s';

BEGIN;

ALTER TABLE "BusinessOrder"
    ADD COLUMN "cancelNote" VARCHAR(300),
    ADD COLUMN "cancelledById" INTEGER,
    ADD COLUMN "locationId" TEXT;
-- Every row is empty here, so the check reads no other table.
ALTER TABLE "BusinessOrder" ADD CONSTRAINT "BusinessOrder_locationId_fkey"
    FOREIGN KEY ("locationId") REFERENCES "BusinessLocation"("id") ON DELETE SET NULL ON UPDATE CASCADE;

CREATE TABLE "ShopOrderStep" (
    "id" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "step" VARCHAR(24) NOT NULL,
    "backTo" VARCHAR(24),
    "byId" INTEGER,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ShopOrderStep_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "ShopOrderStep_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "BusinessOrder"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "ShopOrderStep_orderId_createdAt_idx" ON "ShopOrderStep"("orderId", "createdAt");

CREATE TABLE "ShopOrderProblem" (
    "id" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "businessProfileId" TEXT NOT NULL,
    "customerId" INTEGER NOT NULL,
    "what" VARCHAR(24) NOT NULL,
    "wants" VARCHAR(16) NOT NULL,
    "note" VARCHAR(500),
    "lines" JSONB NOT NULL,
    "status" VARCHAR(16) NOT NULL DEFAULT 'OPEN',
    "answerNote" VARCHAR(500),
    "amountGhs" DECIMAL(20,2),
    "answeredById" INTEGER,
    "answeredAt" TIMESTAMPTZ(3),
    "goods" JSONB,
    "goodsById" INTEGER,
    "goodsAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ShopOrderProblem_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "ShopOrderProblem_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "BusinessOrder"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "ShopOrderProblem_orderId_createdAt_idx" ON "ShopOrderProblem"("orderId", "createdAt");
CREATE INDEX "ShopOrderProblem_businessProfileId_status_createdAt_idx" ON "ShopOrderProblem"("businessProfileId", "status", "createdAt");

COMMIT;
