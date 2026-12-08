-- Table QR dine-in: a customer scans the QR code on a restaurant table and
-- opens (or rejoins) a cedi tab at that table from the Azaman app.
--
-- BusinessTable."scanToken": the random token in the table's QR code
-- (https://azaman.app/t/<token>). Never derived from the table id; NULL until
-- staff first read the table's QR payload; replaced when staff rotate it.
--
-- BusinessProfile."selfServiceDineIn" / "acceptsReservations": the owner's
-- opt-ins (table QR ordering; Book in the app). Both default false, so every
-- existing business starts with both off. Each NOT NULL DEFAULT false column
-- is added in one statement, which PostgreSQL 11+ applies without rewriting
-- the table.
--
-- DineInTab."openedVia": NULL for a staff-opened tab (every existing row), or
-- 'TABLE_QR' for a customer-opened one, which always has a customer and a
-- table.
--
-- Production applies the same DDL through infra/install-business-os-overlay.js
-- (infra/lib/tableScanDdl.js; release chain and boot), guarded so a re-run
-- changes nothing.

ALTER TABLE "BusinessTable" ADD COLUMN "scanToken" VARCHAR(64);

CREATE UNIQUE INDEX "BusinessTable_scanToken_key" ON "BusinessTable"("scanToken");

ALTER TABLE "BusinessProfile"
  ADD COLUMN "selfServiceDineIn" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "BusinessProfile"
  ADD COLUMN "acceptsReservations" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "DineInTab" ADD COLUMN "openedVia" VARCHAR(20);

ALTER TABLE "DineInTab" ADD CONSTRAINT ck_dineintab_opened_via CHECK (
  "openedVia" IS NULL
  OR ("openedVia" = 'TABLE_QR' AND "customerId" IS NOT NULL AND "tableId" IS NOT NULL)
);
