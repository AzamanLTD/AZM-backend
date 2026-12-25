'use strict';

// A database made by `prisma db push` has the columns of the payment history but
// not the functions and triggers that fill them in. A release installs them from
// the same file (infra/install-app-schema-overlay.js).
const fs = require('fs');
const path = require('path');

const MIGRATION = path.join(__dirname, '..', '..', 'prisma', 'migrations', '20261225120000_payment_history', 'migration.sql');

async function installPaymentHistory(db) {
    const statements = fs.readFileSync(MIGRATION, 'utf8').replace(/\r\n/g, '\n')
        .match(/CREATE OR REPLACE (?:FUNCTION[\s\S]*?\$\$;|TRIGGER[\s\S]*?;)/g);
    if (statements?.length !== 5) throw new Error('the payment history migration is not what this helper expects');
    for (const statement of statements) await db.$executeRawUnsafe(statement);
}

/** So suites that come after are as they were without it. */
async function removePaymentHistory(db) {
    for (const name of ['azm_payment_entry_chain', 'azm_payment_entry_keep']) {
        await db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS ${name} ON "ShopPaymentActivity"`);
    }
}

module.exports = { installPaymentHistory, removePaymentHistory };
