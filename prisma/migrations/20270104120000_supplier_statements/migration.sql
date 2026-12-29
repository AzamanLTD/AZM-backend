-- Append-only invoice and settlement records. Existing orders do not establish debt.
CREATE TABLE IF NOT EXISTS "SupplierStatementEntry" (
    "id" TEXT PRIMARY KEY,
    "supplierId" TEXT NOT NULL REFERENCES "Supplier"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    "createdById" INTEGER NOT NULL,
    "requestId" UUID NOT NULL,
    "kind" VARCHAR(8) NOT NULL CHECK ("kind" IN ('INVOICE', 'PAYMENT')),
    "reference" VARCHAR(80) NOT NULL,
    "referenceKey" VARCHAR(240) NOT NULL CHECK (length(trim("referenceKey")) > 0),
    "amountGhs" DECIMAL(12,2) NOT NULL CHECK ("amountGhs" > 0 AND "amountGhs" <> 'NaN'),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS "SupplierStatementEntry_supplierId_requestId_key"
  ON "SupplierStatementEntry" ("supplierId", "requestId");
CREATE UNIQUE INDEX IF NOT EXISTS "SupplierStatementEntry_supplierId_kind_referenceKey_key"
  ON "SupplierStatementEntry" ("supplierId", "kind", "referenceKey");
CREATE INDEX IF NOT EXISTS "SupplierStatementEntry_supplierId_createdAt_id_idx"
  ON "SupplierStatementEntry" ("supplierId", "createdAt", "id");
