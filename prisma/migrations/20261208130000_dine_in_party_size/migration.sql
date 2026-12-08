-- Restaurant reports (2026-12-08): how many people sit at a dine-in table.
--
-- Production applies the same DDL through infra/install-business-os-overlay.js
-- (infra/lib/restaurantReportsDdl.js; release chain and boot), guarded so a
-- re-run changes nothing.

ALTER TABLE "DineInTab" ADD COLUMN "partySize" INTEGER;
