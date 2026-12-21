#!/usr/bin/env node
// Idempotent additive installer for booking expiry (17 Dec 2026): the
// expiresAt and cancelReason columns on Reservation and TransitBooking.
//
// PROVISIONING CONTRACT (DEPLOY_RUNBOOK.md): production DDL is deployed
// EXCLUSIVELY by the overlay installers of `npm run release`; this one is a
// release step and runs in both CI lanes. It is not run at boot. The DDL lives
// in infra/lib/bookingExpiryDdl.js, the same text as
// prisma/migrations/20261217110000_booking_expiry.
//
// Idempotent. FAIL-CLOSED on drift: a missing column aborts with a clear error.

const { PrismaClient } = require('@prisma/client');
const { BOOKING_EXPIRY_DDL, BOOKING_EXPIRY_TABLES, BOOKING_EXPIRY_COLUMNS } = require('./lib/bookingExpiryDdl');

const COLUMNS_SQL = `
  SELECT table_name, column_name
    FROM information_schema.columns
   WHERE table_schema = current_schema() AND table_name = ANY($1::text[])`;

async function installBookingExpiryOverlay(prisma) {
    for (const statement of BOOKING_EXPIRY_DDL) {
        await prisma.$executeRawUnsafe(statement);
    }
    const rows = await prisma.$queryRawUnsafe(COLUMNS_SQL, BOOKING_EXPIRY_TABLES.slice());
    const problems = [];
    for (const table of BOOKING_EXPIRY_TABLES) {
        const have = rows.filter((r) => r.table_name === table).map((r) => r.column_name);
        for (const c of BOOKING_EXPIRY_COLUMNS) {
            if (!have.includes(c)) problems.push(`${table} lacks column ${c}`);
        }
    }
    if (problems.length) throw new Error('booking expiry drift: ' + problems.join('; '));
    return { ok: 1, failed: 0 };
}

async function main() {
    const prisma = new PrismaClient();
    try {
        const result = await installBookingExpiryOverlay(prisma);
        // eslint-disable-next-line no-console
        console.log('[install-booking-expiry-overlay] ok');
        return result;
    } finally {
        await prisma.$disconnect();
    }
}

if (require.main === module) main().catch((err) => {
    // eslint-disable-next-line no-console
    console.error('[install-booking-expiry-overlay] FAILED:', err.message);
    process.exit(1);
});

module.exports = { installBookingExpiryOverlay };
