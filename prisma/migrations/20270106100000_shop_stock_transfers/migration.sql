-- Branch-specific stock only. No existing balance changes during installation.
CREATE TABLE IF NOT EXISTS "StockTransfer" (
    "id" TEXT NOT NULL,
    "businessProfileId" TEXT NOT NULL,
    "fromLocationId" TEXT NOT NULL,
    "toLocationId" TEXT NOT NULL,
    "fromProductId" TEXT NOT NULL,
    "toProductId" TEXT NOT NULL,
    "fromSku" VARCHAR(50) NOT NULL,
    "toSku" VARCHAR(50) NOT NULL,
    "barcode" VARCHAR(100) NOT NULL,
    "productName" VARCHAR(200) NOT NULL,
    "sizeGroup" TEXT,
    "size" TEXT,
    "quantity" INTEGER NOT NULL,
    "receivedQty" INTEGER NOT NULL DEFAULT 0,
    "returnedQty" INTEGER NOT NULL DEFAULT 0,
    "createdById" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "StockTransfer_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "StockTransferAction" (
    "id" TEXT NOT NULL,
    "transferId" TEXT NOT NULL,
    "businessProfileId" TEXT NOT NULL,
    "requestId" VARCHAR(100) NOT NULL,
    "kind" VARCHAR(8) NOT NULL,
    "quantity" INTEGER NOT NULL,
    "expectedRemaining" INTEGER,
    "beforeQty" INTEGER NOT NULL,
    "afterQty" INTEGER NOT NULL,
    "actorId" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "StockTransferAction_pkey" PRIMARY KEY ("id")
);

-- Only one original dispatch can exist for a transfer.
CREATE UNIQUE INDEX IF NOT EXISTS "StockTransferAction_one_dispatch" ON "StockTransferAction" ("transferId") WHERE "kind" = 'DISPATCH';

-- CreateIndex
CREATE INDEX IF NOT EXISTS "StockTransfer_businessProfileId_updatedAt_id_idx" ON "StockTransfer"("businessProfileId", "updatedAt", "id");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "StockTransfer_fromProductId_idx" ON "StockTransfer"("fromProductId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "StockTransfer_toProductId_idx" ON "StockTransfer"("toProductId");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "StockTransfer_businessProfileId_id_key" ON "StockTransfer"("businessProfileId", "id");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "StockTransferAction_businessProfileId_transferId_createdAt_idx" ON "StockTransferAction"("businessProfileId", "transferId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "StockTransferAction_businessProfileId_requestId_key" ON "StockTransferAction"("businessProfileId", "requestId");

-- Apply these even if the structural tables were provisioned by db push.
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = '"StockTransfer"'::regclass AND conname = 'StockTransfer_branches') THEN
        ALTER TABLE "StockTransfer" ADD CONSTRAINT "StockTransfer_branches" CHECK (
        "fromLocationId" <> "toLocationId" AND "fromProductId" <> "toProductId" AND "fromSku" <> "toSku"
        AND btrim("barcode") <> '' AND btrim("fromSku") <> '' AND btrim("toSku") <> ''
    );
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = '"StockTransfer"'::regclass AND conname = 'StockTransfer_sizes') THEN
        ALTER TABLE "StockTransfer" ADD CONSTRAINT "StockTransfer_sizes" CHECK (
        ("sizeGroup" IS NULL AND "size" IS NULL) OR
        ("sizeGroup" IS NOT NULL AND "size" IS NOT NULL AND btrim("sizeGroup") <> '' AND btrim("size") <> '')
    );
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = '"StockTransfer"'::regclass AND conname = 'StockTransfer_balance') THEN
        ALTER TABLE "StockTransfer" ADD CONSTRAINT "StockTransfer_balance" CHECK (
        "quantity" > 0 AND "receivedQty" >= 0 AND "returnedQty" >= 0
        AND "receivedQty"::bigint + "returnedQty" <= "quantity"
    );
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = '"StockTransferAction"'::regclass AND conname = 'StockTransferAction_movement') THEN
        ALTER TABLE "StockTransferAction" ADD CONSTRAINT "StockTransferAction_movement" CHECK (
        "quantity" > 0 AND "beforeQty" >= 0 AND "afterQty" >= 0 AND (
            ("kind" = 'DISPATCH' AND "expectedRemaining" IS NULL
              AND "afterQty" = "beforeQty"::bigint - "quantity")
            OR ("kind" IN ('RECEIVE', 'RETURN') AND "expectedRemaining" IS NOT NULL
              AND "quantity" <= "expectedRemaining"
              AND "afterQty" = "beforeQty"::bigint + "quantity")
        )
    );
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = '"StockTransfer"'::regclass AND conname = 'StockTransfer_businessProfileId_fkey') THEN
        ALTER TABLE "StockTransfer" ADD CONSTRAINT "StockTransfer_businessProfileId_fkey" FOREIGN KEY ("businessProfileId") REFERENCES "BusinessProfile"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = '"StockTransferAction"'::regclass AND conname = 'StockTransferAction_businessProfileId_transferId_fkey') THEN
        ALTER TABLE "StockTransferAction" ADD CONSTRAINT "StockTransferAction_businessProfileId_transferId_fkey" FOREIGN KEY ("businessProfileId", "transferId") REFERENCES "StockTransfer"("businessProfileId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
    END IF;
END;
$$;
