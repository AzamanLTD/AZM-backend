'use strict';

const { Prisma } = require('@prisma/client');
const { serialNumber } = require('./receiptTrace');

function fail(statusCode, code, message) {
    throw Object.assign(new Error(message), { statusCode, code });
}

function invalid() {
    fail(400, 'INVALID_TRANSFER_SERIALS', 'Check the serials against the units being handed over. Use one per unit, up to 100.');
}

function unavailable() {
    fail(409, 'SERIAL_UNAVAILABLE', 'Check the product, branch and serials against the original receipt and last handover.');
}

function keys(body) {
    if (body.serialNumbers === undefined) return [];
    const rows = body.serialNumbers;
    if (!Array.isArray(rows) || rows.length !== body.quantity || rows.length > 100) invalid();
    const ids = Array.from(rows, v => serialNumber(v)?.toUpperCase());
    if (ids.includes(undefined) || new Set(ids).size !== ids.length) invalid();
    return ids.sort();
}

async function enabled(tx) {
    const [row] = await tx.$queryRaw`SELECT to_regclass('"ShopTransferUnit"') IS NOT NULL AS ready`;
    return row?.ready === true;
}

async function tracked(tx, shop, ids) {
    if (!ids.length) return new Set();
    const rows = await tx.$queryRaw`
        SELECT a."transferId"
        FROM "StockTransferAction" a
        WHERE a."businessProfileId" = ${shop} AND a.kind = 'DISPATCH'
        AND a."transferId" IN (${Prisma.join(ids)})
        AND EXISTS (SELECT 1 FROM "ShopTransferUnit" u
            WHERE u."businessProfileId" = a."businessProfileId" AND u."requestId" = a."requestId")`;
    return new Set(rows.map(r => r.transferId));
}

async function matches(tx, shop, requestId, ids) {
    const rows = await tx.$queryRaw`
        SELECT "serialKey" FROM "ShopTransferUnit"
        WHERE "businessProfileId" = ${shop} AND "requestId" = ${requestId}`;
    const saved = new Set(rows.map(r => r.serialKey));
    return ids.length === saved.size && ids.every(id => saved.has(id));
}

// The clerk rescans the actual label at each handover. These events are
// evidence of a transfer, never a claim that a unit is currently for sale.
async function record(tx, shop, transfer, input, ids) {
    const { kind, requestId } = input;
    if (kind !== 'DISPATCH') {
        const required = (await tracked(tx, shop, [transfer.id])).has(transfer.id);
        if (required !== Boolean(ids.length)) invalid();
    }
    if (!ids.length) return;
    if (transfer.size != null || transfer.sizeGroup != null) invalid();

    // Lock in a stable order after the product locks. Read the latest
    // movements in a separate statement so a just-committed move is visible.
    const receipts = await tx.$queryRaw`
        SELECT "serialKey", "productId", "locationId" FROM "ShopUnitReceipt"
        WHERE "businessProfileId" = ${shop} AND "serialKey" IN (${Prisma.join(ids)})
        ORDER BY "serialKey" FOR UPDATE`;
    if (receipts.length !== ids.length) unavailable();
    const movements = await tx.$queryRaw`
        SELECT DISTINCT ON (u."serialKey") u."serialKey", a.kind, a."transferId",
            t."fromProductId", t."toProductId", t."fromLocationId", t."toLocationId"
        FROM "ShopTransferUnit" u
        JOIN "StockTransferAction" a USING ("businessProfileId", "requestId")
        JOIN "StockTransfer" t ON t."businessProfileId" = a."businessProfileId" AND t.id = a."transferId"
        WHERE u."businessProfileId" = ${shop} AND u."serialKey" IN (${Prisma.join(ids)})
        ORDER BY u."serialKey", u.sequence DESC`;
    const latest = new Map(movements.map(r => [r.serialKey, r]));
    for (const unit of receipts) {
        const last = latest.get(unit.serialKey);
        if (kind !== 'DISPATCH') {
            if (last?.kind !== 'DISPATCH' || last.transferId !== transfer.id) unavailable();
            continue;
        }
        if (last && !['RECEIVE', 'RETURN'].includes(last.kind)) unavailable();
        const product = !last ? unit.productId : last.kind === 'RECEIVE' ? last.toProductId : last.fromProductId;
        const location = !last ? unit.locationId : last.kind === 'RECEIVE' ? last.toLocationId : last.fromLocationId;
        if (product !== transfer.fromProductId || location !== transfer.fromLocationId) unavailable();
    }
    const rows = ids.map(id => Prisma.sql`(${shop}, ${id}, ${requestId})`);
    await tx.$executeRaw`
        INSERT INTO "ShopTransferUnit" ("businessProfileId", "serialKey", "requestId")
        VALUES ${Prisma.join(rows)}`;
}

module.exports = { enabled, keys, tracked, matches, record };
