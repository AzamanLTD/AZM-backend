-- New opt-in receipt evidence only. Existing orders have no assumed serials.
CREATE TABLE "ShopUnitReceipt" (
    "businessProfileId" TEXT NOT NULL,
    "serialKey" VARCHAR(64) NOT NULL,
    "serialNumber" VARCHAR(64) NOT NULL,
    "purchaseOrderItemId" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "poNumber" VARCHAR(50) NOT NULL,
    "productId" TEXT NOT NULL,
    "productName" VARCHAR(200) NOT NULL,
    "locationId" TEXT NOT NULL,
    "locationName" TEXT NOT NULL,
    "receivedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "ShopUnitReceipt_pkey" PRIMARY KEY ("businessProfileId", "serialKey"),
    CONSTRAINT "ShopUnitReceipt_businessProfileId_fkey" FOREIGN KEY ("businessProfileId")
        REFERENCES "BusinessProfile"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "ShopUnitReceipt_purchaseOrderItemId_position_key"
    ON "ShopUnitReceipt"("purchaseOrderItemId", "position");
