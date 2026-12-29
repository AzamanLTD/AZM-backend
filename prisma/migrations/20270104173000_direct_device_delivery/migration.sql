-- A signed-in app keeps the same non-secret handle for deduplicating
-- receipts when its refresh token rotates. Existing sessions need no backfill.
ALTER TABLE "RefreshToken" ADD COLUMN "chatDeviceId" TEXT;

CREATE TABLE "DirectDeviceDelivery" (
    "messageId" TEXT NOT NULL,
    "deviceId" TEXT NOT NULL,
    "userId" INTEGER NOT NULL,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "DirectDeviceDelivery_pkey" PRIMARY KEY ("messageId", "deviceId"),
    CONSTRAINT "DirectDeviceDelivery_messageId_fkey" FOREIGN KEY ("messageId")
        REFERENCES "DirectMessage"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "DirectDeviceDelivery_userId_fkey" FOREIGN KEY ("userId")
        REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "DirectDeviceDelivery_userId_idx" ON "DirectDeviceDelivery"("userId");
