-- Booking expiry (17 Dec 2026). Additive and idempotent; no data change.
-- OWNER: apply last, with the other prepared migrations (npm run release runs
-- infra/install-booking-expiry-overlay.js, which carries these same statements).
-- Apply 20261217100000_order_expiry_settings first or together with this one.
ALTER TABLE "Reservation" ADD COLUMN IF NOT EXISTS "expiresAt" TIMESTAMP(3);
ALTER TABLE "Reservation" ADD COLUMN IF NOT EXISTS "cancelReason" VARCHAR(40);
ALTER TABLE "TransitBooking" ADD COLUMN IF NOT EXISTS "expiresAt" TIMESTAMP(3);
ALTER TABLE "TransitBooking" ADD COLUMN IF NOT EXISTS "cancelReason" VARCHAR(40);
