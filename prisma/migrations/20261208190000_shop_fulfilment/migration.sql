-- Shop fulfilment: pickup or delivery, the order steps the customer sees,
-- and saved delivery addresses. Same DDL as infra/lib/shopFulfilmentDdl.js.
ALTER TABLE "BusinessOrder" ADD COLUMN IF NOT EXISTS "fulfilment" VARCHAR(10);
ALTER TABLE "BusinessOrder" ADD COLUMN IF NOT EXISTS "shopStage" VARCHAR(24);
ALTER TABLE "BusinessOrder" ADD COLUMN IF NOT EXISTS "shopStageAt" TIMESTAMP(3);
ALTER TABLE "BusinessOrder" ADD COLUMN IF NOT EXISTS "deliveryAddress" JSONB;
ALTER TABLE "BusinessOrder" ADD COLUMN IF NOT EXISTS "handedOverById" INTEGER;

CREATE TABLE IF NOT EXISTS "CustomerAddress" (
    "id" TEXT NOT NULL,
    "userId" INTEGER NOT NULL,
    "label" VARCHAR(40),
    "line1" VARCHAR(200) NOT NULL,
    "area" VARCHAR(100),
    "city" VARCHAR(100),
    "landmark" VARCHAR(200),
    "phone" VARCHAR(20),
    "latitude" DOUBLE PRECISION,
    "longitude" DOUBLE PRECISION,
    "isDefault" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "CustomerAddress_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "CustomerAddress_userId_idx" ON "CustomerAddress"("userId");
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'CustomerAddress_userId_fkey') THEN
    ALTER TABLE "CustomerAddress" ADD CONSTRAINT "CustomerAddress_userId_fkey"
      FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;
