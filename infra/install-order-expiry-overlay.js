#!/usr/bin/env node
// Idempotent additive installer for order expiry (17 Dec 2026): the
// BusinessOrder.expiresAt and cancelReason columns and the OrderExpirySetting
// table.
//
// PROVISIONING CONTRACT (DEPLOY_RUNBOOK.md): production DDL is deployed
// EXCLUSIVELY by the overlay installers of `npm run release`; this one is a
// release step and runs in both CI lanes. It is not run at boot. The DDL lives
// in infra/lib/orderExpiryDdl.js, the same text as
// prisma/migrations/20261217100000_order_expiry_settings.
//
// Idempotent: safe to re-run on every release. FAIL-CLOSED on drift: a missing
// table or column aborts with a clear error.

const { PrismaClient } = require('@prisma/client');
const { ORDER_EXPIRY_DDL } = require('./lib/orderExpiryDdl');

const EXPECTED_COLUMNS = Object.freeze({
    OrderExpirySetting: ['id', 'windowKey', 'scopeKey', 'minutes', 'updatedById', 'updatedAt', 'createdAt'],
});
const ORDER_COLUMNS = Object.freeze(['expiresAt', 'cancelReason']);

const COLUMNS_SQL = `
  SELECT table_name, column_name
    FROM information_schema.columns
   WHERE table_schema = current_schema() AND table_name = ANY($1::text[])
   ORDER BY table_name, ordinal_position`;

async function installOrderExpiryOverlay(prisma) {
    for (const statement of ORDER_EXPIRY_DDL) {
        await prisma.$executeRawUnsafe(statement);
    }
    const problems = [];
    const columns = await prisma.$queryRawUnsafe(COLUMNS_SQL, ['OrderExpirySetting', 'BusinessOrder']);
    const have = (t) => columns.filter((c) => c.table_name === t).map((c) => c.column_name);
    const settingHave = have('OrderExpirySetting');
    if (!settingHave.length) problems.push('OrderExpirySetting is missing');
    for (const c of EXPECTED_COLUMNS.OrderExpirySetting) {
        if (settingHave.length && !settingHave.includes(c)) problems.push(`OrderExpirySetting lacks column ${c}`);
    }
    const orderHave = have('BusinessOrder');
    for (const c of ORDER_COLUMNS) {
        if (!orderHave.includes(c)) problems.push(`BusinessOrder lacks column ${c}`);
    }
    if (problems.length) throw new Error('order expiry drift: ' + problems.join('; '));
    return { ok: 1, failed: 0 };
}

async function main() {
    const prisma = new PrismaClient();
    try {
        const result = await installOrderExpiryOverlay(prisma);
        // eslint-disable-next-line no-console
        console.log('[install-order-expiry-overlay] ok');
        return result;
    } finally {
        await prisma.$disconnect();
    }
}

if (require.main === module) main().catch((err) => {
    // eslint-disable-next-line no-console
    console.error('[install-order-expiry-overlay] FAILED:', err.message);
    process.exit(1);
});

module.exports = { installOrderExpiryOverlay, EXPECTED_COLUMNS, ORDER_COLUMNS };
