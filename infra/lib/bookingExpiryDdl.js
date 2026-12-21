// infra/lib/bookingExpiryDdl.js
// =============================================================================
// Booking expiry (17 Dec 2026): two nullable columns each on Reservation (Stay)
// and TransitBooking (Ride seats). Additive only; each statement checks first,
// so running it again changes nothing. No existing row is touched.
//
// Same DDL as prisma/migrations/20261217110000_booking_expiry.
// __tests__/booking-expiry.schema.test.js keeps the three in step.
// =============================================================================
'use strict';

const BOOKING_EXPIRY_TABLES = Object.freeze(['Reservation', 'TransitBooking']);
const BOOKING_EXPIRY_COLUMNS = Object.freeze(['expiresAt', 'cancelReason']);

const BOOKING_EXPIRY_DDL = Object.freeze([
    `ALTER TABLE "Reservation" ADD COLUMN IF NOT EXISTS "expiresAt" TIMESTAMP(3);`,
    `ALTER TABLE "Reservation" ADD COLUMN IF NOT EXISTS "cancelReason" VARCHAR(40);`,
    `ALTER TABLE "TransitBooking" ADD COLUMN IF NOT EXISTS "expiresAt" TIMESTAMP(3);`,
    `ALTER TABLE "TransitBooking" ADD COLUMN IF NOT EXISTS "cancelReason" VARCHAR(40);`,
]);

module.exports = { BOOKING_EXPIRY_DDL, BOOKING_EXPIRY_TABLES, BOOKING_EXPIRY_COLUMNS };
