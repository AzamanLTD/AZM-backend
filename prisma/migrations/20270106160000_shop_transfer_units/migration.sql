-- Only physically scanned units acquire a transfer history. The original
-- receipt and the existing branch actions retain their own identifiers.
CREATE TABLE "ShopTransferUnit" (
    "sequence" BIGSERIAL PRIMARY KEY,
    "businessProfileId" TEXT NOT NULL,
    "serialKey" VARCHAR(64) NOT NULL,
    "requestId" VARCHAR(100) NOT NULL,
    CONSTRAINT "ShopTransferUnit_businessProfileId_serialKey_fkey"
        FOREIGN KEY ("businessProfileId", "serialKey") REFERENCES "ShopUnitReceipt"("businessProfileId", "serialKey")
        ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "ShopTransferUnit_businessProfileId_requestId_fkey"
        FOREIGN KEY ("businessProfileId", "requestId") REFERENCES "StockTransferAction"("businessProfileId", "requestId")
        ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "ShopTransferUnit_businessProfileId_requestId_serialKey_key"
    ON "ShopTransferUnit"("businessProfileId", "requestId", "serialKey");
CREATE INDEX "ShopTransferUnit_businessProfileId_serialKey_sequence_idx"
    ON "ShopTransferUnit"("businessProfileId", "serialKey", "sequence");
