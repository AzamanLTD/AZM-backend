-- Only units physically identified at checkout acquire a sale record.
-- Preserve all earlier orders, including those with no serial evidence.
CREATE TABLE "ShopSaleUnit" (
    "businessProfileId" TEXT NOT NULL,
    "serialKey" VARCHAR(64) NOT NULL,
    "orderItemId" TEXT NOT NULL,
    "locationId" TEXT NOT NULL,
    "active" BOOLEAN DEFAULT TRUE,
    "soldAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "returnedAt" TIMESTAMPTZ(3),
    CONSTRAINT "ShopSaleUnit_pkey" PRIMARY KEY ("businessProfileId", "serialKey", "orderItemId"),
    CONSTRAINT "ShopSaleUnit_businessProfileId_serialKey_fkey"
        FOREIGN KEY ("businessProfileId", "serialKey") REFERENCES "ShopUnitReceipt"("businessProfileId", "serialKey")
        ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "ShopSaleUnit_orderItemId_fkey"
        FOREIGN KEY ("orderItemId") REFERENCES "BusinessOrderItem"("id")
        ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "ShopSaleUnit_state_check" CHECK (
        ("active" IS TRUE AND "returnedAt" IS NULL) OR
        ("active" IS NULL AND "returnedAt" IS NOT NULL)
    )
);
-- NULL values are distinct. Released units can be sold again while their
-- previous orders remain auditable. A competing TRUE claim is rejected.
CREATE UNIQUE INDEX "ShopSaleUnit_businessProfileId_serialKey_active_key"
    ON "ShopSaleUnit"("businessProfileId", "serialKey", "active");
CREATE INDEX "ShopSaleUnit_orderItemId_idx" ON "ShopSaleUnit"("orderItemId");
CREATE INDEX "ShopUnitReceipt_businessProfileId_productId_idx"
    ON "ShopUnitReceipt"("businessProfileId", "productId");
