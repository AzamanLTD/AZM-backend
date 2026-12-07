-- Cedi-only products: BusinessProduct."priceUsdc" becomes optional.
--
-- A merchant prices in cedis (BusinessPrice, confirmed by the merchant who
-- typed it). A product priced only in cedis keeps priceUsdc NULL: never 0 and
-- never a USDC figure converted from the cedi price. Every USDC charging path
-- refuses a NULL price with USDC_PRICE_UNAVAILABLE.
--
-- DROP NOT NULL changes no row and does not scan the table.
--
-- Production applies the same DDL through
-- infra/install-marketplace-discovery-overlay.js (release chain and boot),
-- guarded by a catalogue check so a re-run does nothing.

ALTER TABLE "BusinessProduct" ALTER COLUMN "priceUsdc" DROP NOT NULL;
