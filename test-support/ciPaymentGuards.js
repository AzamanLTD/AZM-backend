'use strict';

// Prisma creates the columns and indexes in the disposable CI database.
// Bring over only the CHECKs and insert trigger that db push cannot express.
const fs = require('node:fs');
const path = require('node:path');

function paymentGuardsSql() {
    const read = (name) => fs.readFileSync(path.join(__dirname, '../prisma/migrations', name, 'migration.sql'), 'utf8');
    const payments = read('20261227180000_payment_participants');
    const orders = read('20261227210000_shop_acceptance');
    const check = (sql, name) => {
        const line = sql.split(/\r?\n/).find((s) => s.trim().startsWith(`ADD CONSTRAINT "${name}" CHECK (`));
        if (!line || !/\)[,;]$/.test(line.trim())) throw new Error(`Missing complete check for ${name}`);
        return line.trim().slice(0, -1);
    };
    const trigger = payments.match(/CREATE FUNCTION capture_payment_participants\(\)[\s\S]*?EXECUTE FUNCTION capture_payment_participants\(\);/);
    if (!trigger) throw new Error('Missing payment participant trigger');
    return `BEGIN;
        ALTER TABLE "ExternalPayment" ${check(payments, 'payment_participants')};
        ALTER TABLE "BusinessOrder" ${check(orders, 'shop_acceptance_state')};
        ${trigger[0]}
        COMMIT;`;
}

async function main() {
    const url = new URL(process.env.TEST_DATABASE_URL);
    if (process.env.GITHUB_ACTIONS !== 'true' || process.env.NODE_ENV !== 'test' ||
        url.href !== new URL(process.env.DATABASE_URL).href || url.hostname !== 'localhost' ||
        url.port !== '5432' || url.pathname !== '/azm_test' || url.search !== '?schema=public') {
        throw new Error('Payment guard setup requires the disposable Actions database');
    }
    await applyPaymentGuards(url);
}

// Called only after db push on a new test database. Isolated financial suites
// create their own databases and cannot inherit the main workflow's trigger.
async function applyPaymentGuards(url) {
    if (process.env.NODE_ENV !== 'test' || !/^\/azm_[a-z0-9_]+$/.test(url.pathname)) {
        throw new Error('Payment guards require an Azaman test database');
    }
    const { Client } = require('pg');
    const client = new Client({ connectionString: url.href });
    await client.connect();
    try {
        await client.query(paymentGuardsSql());
        await require('../infra/lib/verifyPaymentParticipants').verifyPaymentParticipants(client);
    } finally {
        await client.end();
    }
}

if (require.main === module) main().catch((err) => { console.error(err.message); process.exitCode = 1; });
module.exports = { paymentGuardsSql, applyPaymentGuards };
