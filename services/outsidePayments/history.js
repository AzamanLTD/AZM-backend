'use strict';

// =============================================================================
// The unbroken history of a bill: issued, details shown, proof sent, confirmed,
// a problem, refunded, released. Entries are only ever added.
//
// They are the rows of ShopPaymentActivity, written by everything that touches a
// payment. The database gives each one its place in the bill's chain and a
// fingerprint: the SHA-256 of what it says and of the fingerprint before it
// (migration 20261225120000_payment_history). An entry that was changed, taken
// out or slipped in no longer fits, and `intact` says so. Both sides of a bill are
// shown the newest fingerprint, so neither they nor Azaman can rewrite it unseen.
//
// Bills from before this have no chain until their next entry (`intact` null).
// =============================================================================

const { log } = require('./record');

/** When Azaman itself acts and no person does. */
const AZAMAN = 0;

const has = async (tx, bill, action, revision) => {
    const [row] = await tx.$queryRaw`SELECT id FROM "ShopPaymentActivity" WHERE "billKind"=${bill.kind} AND "billId"=${bill.id}
        AND action=${action} AND (${revision}::text IS NULL OR revision=${revision}) LIMIT 1`;
    return Boolean(row);
};

/** The first entry of a bill. The caller holds the bill. */
async function issued(tx, { bill, business, outlet = null }) {
    if (await has(tx, bill, 'ISSUED', null)) return;
    await log(tx, {
        actor: business.userId, action: 'ISSUED', business: business.id, outlet, bill, amount: bill.amount,
        reason: bill.issuedAt ? new Date(bill.issuedAt).toISOString() : null,
    });
}

/** The customer was shown where to pay. Once for each version of the details. */
async function shown(tx, { bill, business, revision, outlet = null }) {
    if (await has(tx, bill, 'DETAILS_SHOWN', revision)) return;
    await issued(tx, { bill, business, outlet });
    await log(tx, { actor: bill.payer, action: 'DETAILS_SHOWN', business: business.id, outlet, bill, amount: bill.amount, revision });
}

/** Nobody paid in time and it was let go, by a sweep. In the sweep's transaction. */
const released = (tx, { kind, id, business, reason }) => log(tx, { actor: AZAMAN, action: 'RELEASED', business, bill: { kind, id }, reason });

/** The newest fingerprint of a bill, or null when it has none yet. */
async function fingerprintOf(tx, bill) {
    const [row] = await tx.$queryRaw`SELECT hash FROM "ShopPaymentActivity" WHERE "billKind"=${bill.kind} AND "billId"=${bill.id} AND hash IS NOT NULL
        ORDER BY place DESC LIMIT 1`;
    return row?.hash ?? null;
}

/** Every entry of a bill, oldest first, and whether the chain still fits. */
async function historyOf(tx, bill) {
    const rows = await tx.$queryRaw`SELECT a.actor,u.username,a.action,a.amount::text,a.reason,a.revision,a.created AS at,a.place,a.hash,a."prevHash",
        a.hash IS NOT NULL AND a.hash=azm_payment_entry_hash(a) AS own
        FROM "ShopPaymentActivity" a LEFT JOIN "User" u ON u.id=a.actor WHERE a."billKind"=${bill.kind} AND a."billId"=${bill.id} ORDER BY a.place NULLS FIRST,a.id`;
    const chained = rows.filter((row) => row.hash !== null || row.place !== null);
    const intact = chained.every((row, i) => row.own && row.place === i + 1 && row.prevHash === (i ? chained[i - 1].hash : null));
    return {
        intact: chained.length ? intact : null,
        fingerprint: chained.length ? chained[chained.length - 1].hash : null,
        history: rows.map(({ own, prevHash, place, ...row }) => row),
    };
}

module.exports = { AZAMAN, issued, shown, released, fingerprintOf, historyOf };
