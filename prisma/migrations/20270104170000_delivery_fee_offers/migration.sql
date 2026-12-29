CREATE TABLE "DeliveryFeeOffer" (
    "orderId" TEXT NOT NULL REFERENCES "BusinessOrder"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "version" INTEGER NOT NULL CHECK ("version" > 0),
    "courier" JSONB NOT NULL,
    "amountGhs" DECIMAL(8,2) NOT NULL CHECK ("amountGhs" >= 0 AND "amountGhs" <> 'NaN'),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "decision" VARCHAR(8) CHECK ("decision" IN ('ACCEPTED','DECLINED')),
    "decidedAt" TIMESTAMP(3),
    "replacedAt" TIMESTAMP(3),
    PRIMARY KEY ("orderId", "version"),
    CHECK (("decision" IS NULL) = ("decidedAt" IS NULL)),
    CHECK ("expiresAt" > "createdAt")
);
CREATE UNIQUE INDEX "DeliveryFeeOffer_one_current" ON "DeliveryFeeOffer" ("orderId") WHERE "replacedAt" IS NULL;
