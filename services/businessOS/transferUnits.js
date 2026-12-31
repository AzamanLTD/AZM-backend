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

// The till and the transfer desk use the same receipt locks after locking
// the product rows. Read the current state only after taking those locks.
async function lockUnits(tx, shop, ids) {
    const receipts = await tx.$queryRaw`
        SELECT "serialKey", "productId", "locationId" FROM "ShopUnitReceipt"
        WHERE "businessProfileId" = ${shop} AND "serialKey" IN (${Prisma.join(ids)})
        ORDER BY "serialKey" FOR UPDATE`;
    if (receipts.length !== ids.length) return [];
    const movements = await tx.$queryRaw`
        SELECT DISTINCT ON (u."serialKey") u."serialKey", a.kind, a."transferId",
            t."fromProductId", t."toProductId", t."fromLocationId", t."toLocationId"
        FROM "ShopTransferUnit" u
        JOIN "StockTransferAction" a USING ("businessProfileId", "requestId")
        JOIN "StockTransfer" t ON t."businessProfileId" = a."businessProfileId" AND t.id = a."transferId"
        WHERE u."businessProfileId" = ${shop} AND u."serialKey" IN (${Prisma.join(ids)})
        ORDER BY u."serialKey", u.sequence DESC`;
    const latest = new Map(movements.map(r => [r.serialKey, r]));
    return receipts.map(unit => {
        const last = latest.get(unit.serialKey);
        if (!last) return unit;
        const serialKey = unit.serialKey;
        if (last.kind === 'RECEIVE') return { serialKey, productId: last.toProductId, locationId: last.toLocationId };
        if (last.kind === 'RETURN') return { serialKey, productId: last.fromProductId, locationId: last.fromLocationId };
        return { serialKey, inTransit: last.kind === 'DISPATCH' ? last.transferId : null };
    });
}

async function hasSoldUnit(tx, shop, ids) {
    const [sold] = await tx.$queryRaw`
        SELECT 1 FROM "ShopSaleUnit" WHERE "businessProfileId" = ${shop}
        AND "serialKey" IN (${Prisma.join(ids)}) AND "active" IS TRUE LIMIT 1`;
    return Boolean(sold);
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

    const units = await lockUnits(tx, shop, ids);
    if (units.length !== ids.length) unavailable();
    const [sales] = await tx.$queryRaw`SELECT to_regclass('"ShopSaleUnit"') IS NOT NULL AS ready`;
    if (sales.ready && await hasSoldUnit(tx, shop, ids)) unavailable();
    for (const unit of units) {
        if (kind === 'DISPATCH') {
            if (unit.productId !== transfer.fromProductId || unit.locationId !== transfer.fromLocationId) unavailable();
        } else if (unit.inTransit !== transfer.id) unavailable();
    }
    const rows = ids.map(id => Prisma.sql`(${shop}, ${id}, ${requestId})`);
    await tx.$executeRaw`
        INSERT INTO "ShopTransferUnit" ("businessProfileId", "serialKey", "requestId")
        VALUES ${Prisma.join(rows)}`;
}

module.exports = { enabled, keys, tracked, matches, record, lockUnits, hasSoldUnit };
