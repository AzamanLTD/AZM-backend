'use strict';

const { Prisma } = require('@prisma/client');
const { serialNumber } = require('./receiptTrace');

function refuse(statusCode, code, message) {
    throw Object.assign(new Error(message), { statusCode, code });
}

// Older databases must still support normal receipts before the owner applies
// the additive migration. Never silently discard evidence sent by a client.
async function serialsAvailable(db) {
    const [row] = await db.$queryRaw`SELECT to_regclass('"ShopUnitReceipt"') IS NOT NULL AS ready`;
    return row?.ready === true;
}

function unavailable() {
    refuse(503, 'SERIALS_UNAVAILABLE', 'Serial registration is unavailable. No serials were saved.');
}

async function registerUnits(tx, { businessProfileId, poNumber, receivedAt, lines, names }) {
    if (lines.some(line => line.receiptTrace?.serialNumbers && line.before == null)) {
        refuse(409, 'RECEIPT_CHANGED', 'Track stock for this product before adding serials.');
    }
    const rows = new Map();
    for (const line of lines) {
        const trace = line.receiptTrace;
        if (!trace?.serialNumbers) continue;
        trace.serialNumbers.forEach((number, position) => {
            const key = number.toUpperCase();
            if (rows.has(key)) refuse(400, 'INVALID_RECEIPT_TRACE', 'A serial was entered on more than one line.');
            rows.set(key, Prisma.sql`(
                ${businessProfileId}, ${key}, ${number}, ${line.itemId}, ${position},
                ${poNumber}, ${line.productId}, ${names.get(line.itemId)}, ${trace.locationId},
                ${trace.locationName}, ${receivedAt}
            )`);
        });
    }
    if (!rows.size) return;
    if (!await serialsAvailable(tx)) unavailable();
    // Acquire unique keys in the same order even for a different scan order.
    // A conflict rolls back this entire transaction, including stock and PO.
    const values = [...rows.keys()].sort().map(k => rows.get(k));
    // Bound SQL parameters per statement. Preserve the global key order.
    for (let offset = 0; offset < values.length; offset += 500) {
        const batch = values.slice(offset, offset + 500);
        const written = await tx.$executeRaw`
            INSERT INTO "ShopUnitReceipt"
            ("businessProfileId", "serialKey", "serialNumber", "purchaseOrderItemId", "position",
             "poNumber", "productId", "productName", "locationId", "locationName", "receivedAt")
            VALUES ${Prisma.join(batch)}
            ON CONFLICT ("businessProfileId", "serialKey") DO NOTHING`;
        if (written !== batch.length) {
            refuse(409, 'SERIAL_ALREADY_RECEIVED', 'A serial is already registered at this shop. No stock was added.');
        }
    }
}

async function lookupUnit(db, businessProfileId, body) {
    const number = serialNumber(body?.serialNumber);
    if (!number || Object.keys(body).length !== 1) {
        refuse(400, 'INVALID_SERIAL', 'Enter one serial number.');
    }
    if (!await serialsAvailable(db)) unavailable();
    const [receipt] = await db.$queryRaw`
        SELECT "serialNumber", "productId", "productName", "locationId", "locationName", "poNumber", "receivedAt"
        FROM "ShopUnitReceipt"
        WHERE "businessProfileId" = ${businessProfileId} AND "serialKey" = ${number.toUpperCase()}`;
    if (!receipt) refuse(404, 'SERIAL_NOT_FOUND', 'No matching receipt at this shop.');
    return receipt;
}

module.exports = { registerUnits, lookupUnit, serialsAvailable };
