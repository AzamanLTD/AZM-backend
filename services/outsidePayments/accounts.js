'use strict';

// Where a business is paid, now and before.
//
// ShopReceivingAccount holds only the details in use, and those that wait for
// Azaman. A payment keeps the revision its customer was shown, so every version
// is also kept as it was (ShopReceivingAccountVersion). It is written once and
// never changed: after the business changed or removed its account, both sides of
// a payment still see the name, the network or bank and the number.

const { read } = require('../externalPaymentStore');

const TEST_REVISION = 'test';
// Not a number anyone could pay to.
const TEST_DETAILS = Object.freeze({ channel: 'MOMO', provider: 'TEST NETWORK', accountName: 'TEST SHOP, DO NOT PAY', accountNumber: '000 000 0000' });

const shownOf = (sealed) => {
    const { channel, provider, accountName, accountNumber } = read(sealed);
    return { channel, provider, accountName, accountNumber };
};

/** Keep the details the business has now. Before and after every change of them; again changes nothing. */
async function keepVersions(tx, business) {
    await tx.$executeRaw`INSERT INTO "ShopReceivingAccountVersion" (revision,business,owner,details)
        SELECT revision,business,owner,details FROM "ShopReceivingAccount" WHERE business=${business}
        UNION ALL SELECT "pendingRevision",business,owner,"pendingDetails" FROM "ShopReceivingAccount"
        WHERE business=${business} AND "pendingRevision" IS NOT NULL AND "pendingDetails" IS NOT NULL
        ON CONFLICT (revision) DO NOTHING`;
}

/** The approved account of the business as it is now, or null. */
async function accountOf(tx, business) {
    if (business.isTesting) return { revision: TEST_REVISION, details: TEST_DETAILS };
    const [row] = await tx.$queryRaw`SELECT revision,details FROM "ShopReceivingAccount"
        WHERE business=${business.id} AND owner=${business.userId}::int AND approved`;
    return row ? { revision: row.revision, details: shownOf(row.details) } : null;
}

/** Were these details once approved for this business? Then somebody may have paid to them. */
async function wasApproved(tx, business, revision) {
    const [row] = await tx.$queryRaw`SELECT id FROM "ShopPaymentActivity"
        WHERE business=${business.id} AND revision=${revision} AND action IN ('APPROVED','APPROVED_BY_NAME') LIMIT 1`;
    return Boolean(row);
}

/** The details this bill's customer was shown last, or null when they never were. */
async function lastShown(tx, bill) {
    const [row] = await tx.$queryRaw`SELECT revision FROM "ShopPaymentActivity" WHERE "billKind"=${bill.kind} AND "billId"=${bill.id}
        AND action='DETAILS_SHOWN' ORDER BY id DESC LIMIT 1`;
    return row?.revision ?? null;
}

/**
 * The details behind each revision, as a function: { channel, provider,
 * accountName, accountNumber, inUse }, or null when nothing was kept (changed
 * before versions were).
 */
async function detailsBehind(tx, business, revisions) {
    const asked = [...new Set(revisions.filter(Boolean))];
    const known = new Map();
    if (asked.includes(TEST_REVISION)) known.set(TEST_REVISION, { ...TEST_DETAILS, inUse: business.isTesting });
    if (asked.some((revision) => revision !== TEST_REVISION)) {
        const rows = await tx.$queryRaw`SELECT revision,details,approved AS "inUse" FROM "ShopReceivingAccount" WHERE business=${business.id} AND revision=ANY(${asked}::text[])
            UNION ALL SELECT revision,details,false FROM "ShopReceivingAccountVersion" WHERE business=${business.id} AND revision=ANY(${asked}::text[])`;
        for (const row of rows) if (!known.has(row.revision) || row.inUse) known.set(row.revision, { ...shownOf(row.details), inUse: row.inUse });
    }
    return (revision) => known.get(revision) ?? null;
}

module.exports = { TEST_DETAILS, TEST_REVISION, keepVersions, accountOf, wasApproved, lastShown, detailsBehind };
