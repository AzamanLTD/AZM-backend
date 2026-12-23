CREATE TABLE "ShopReceivingAccount" (
  business TEXT PRIMARY KEY REFERENCES "BusinessProfile"(id),
  owner INTEGER NOT NULL, revision TEXT NOT NULL UNIQUE, details TEXT NOT NULL,
  approved BOOLEAN NOT NULL DEFAULT FALSE
);
CREATE TABLE "ShopReceiptGrant" (
  outlet TEXT NOT NULL REFERENCES "BusinessLocation"(id) ON DELETE CASCADE,
  employee TEXT NOT NULL REFERENCES "BusinessEmployee"(id) ON DELETE CASCADE,
  owner INTEGER NOT NULL, holder INTEGER NOT NULL,
  PRIMARY KEY (outlet,employee)
);
CREATE TABLE "ShopReceipt" (
  "orderId" TEXT PRIMARY KEY REFERENCES "BusinessOrder"(id),
  business TEXT NOT NULL, outlet TEXT NOT NULL REFERENCES "BusinessLocation"(id),
  owner INTEGER NOT NULL, buyer INTEGER NOT NULL, amount DECIMAL(20,2) NOT NULL CHECK(amount>0),
  revision TEXT, version INTEGER NOT NULL DEFAULT 1 CHECK(version BETWEEN 1 AND 3),
  payload TEXT, image TEXT, created TIMESTAMPTZ(3) NOT NULL DEFAULT NOW(),
  updated TIMESTAMPTZ(3) NOT NULL DEFAULT NOW()
);
CREATE INDEX "ShopReceipt_business_outlet_idx" ON "ShopReceipt"(business,outlet);
CREATE TABLE "ShopPaymentActivity" (
  id BIGSERIAL PRIMARY KEY, business TEXT NOT NULL, actor INTEGER NOT NULL,
  outlet TEXT, "orderId" TEXT, employee TEXT, action TEXT NOT NULL, revision TEXT,
  amount DECIMAL(20,2), reason TEXT, created TIMESTAMPTZ(3) NOT NULL DEFAULT NOW()
);
CREATE INDEX "ShopPaymentActivity_orderId_idx" ON "ShopPaymentActivity"("orderId");
