'use strict';

const { Prisma } = require('@prisma/client');
const { serialNumber } = require('./receiptTrace');
const { lockUnits, hasSoldUnit } = require('./transferUnits');

// Private evidence only. Never put a label in an error, audit payload or receipt.
class TillUnitError extends Error {
    constructor(statusCode, code, message) {
        super(message);
        this.statusCode = statusCode;
        this.code = code;
    }
}

function invalid() {
    throw new TillUnitError(400, 'INVALID_TILL_SERIALS', 'Use one distinct serial per unit, up to 50 per line and 100 per sale.');
}

function unavailable() {
    throw new TillUnitError(409, 'SERIAL_UNAVAILABLE', 'Check the physical units against this branch, product and original receipt.');
}

function required() {
    throw new TillUnitError(409, 'SERIALS_REQUIRED', 'Check every physical unit and enter its serial before continuing.');
}

function checkAccess(ready, impersonating) {
    if (impersonating) throw new TillUnitError(403, 'SERIALS_FORBIDDEN', 'Only store staff can record physical units.');
    if (!ready) throw new TillUnitError(503, 'SERIALS_UNAVAILABLE', 'Serial tracking is unavailable. No stock changed.');
}

function normalize(numbers, limit) {
    if (numbers === undefined) return [];
    if (!Array.isArray(numbers) || !numbers.length || numbers.length > limit) invalid();
    const ids = Array.from(numbers, n => serialNumber(n)?.toUpperCase());
    if (ids.includes(undefined) || new Set(ids).size !== ids.length) invalid();
    return ids.sort();
}

function keys({ serialNumbers, quantity }) {
    const ids = normalize(serialNumbers, 50);
    if (ids.length && ids.length !== quantity) invalid();
    return ids;
}

async function capability(db) {
    if (typeof db.$queryRaw !== 'function') return {};
    const rows = await db.$queryRaw`
        SELECT to_regclass('"ShopUnitReceipt"') IS NOT NULL AS receipts,
               to_regclass('"ShopTransferUnit"') IS NOT NULL AS transfers,
               to_regclass('"ShopSaleUnit"') IS NOT NULL AS sales,
               EXISTS (SELECT 1 FROM pg_index
                   WHERE indrelid = to_regclass('"ShopSaleUnit"')
                   AND indexrelid = to_regclass('"ShopSaleUnit_businessProfileId_serialKey_active_key"')
                   AND indisvalid AND indisunique) AS exclusive`;
    return rows?.[0] ?? {};
}

const ready = c => Boolean(c.receipts && c.transfers && c.sales && c.exclusive);
async function enabled(db) {
    return ready(await capability(db));
}

// Once receipt or transfer evidence exists, even a client with no scanner
// must supply unit identities. This check also works before the sale migration.
async function requirements(db, shop, productIds, state) {
    const ids = [...new Set(productIds)];
    if (!ids.length) return new Set();
    const cap = state ?? await capability(db);
    if (!cap.receipts) {
        if (cap.transfers || cap.sales) checkAccess(false, false);
        return new Set();
    }
    const incoming = cap.transfers ? Prisma.sql`
        UNION
        SELECT t."toProductId" AS "productId" FROM "StockTransfer" t
        JOIN "StockTransferAction" a ON a."businessProfileId" = t."businessProfileId" AND a."transferId" = t.id
        WHERE t."businessProfileId" = ${shop} AND t."toProductId" IN (${Prisma.join(ids)})
        AND a.kind = 'RECEIVE' AND EXISTS (
            SELECT 1 FROM "ShopTransferUnit" u WHERE u."businessProfileId" = t."businessProfileId"
            AND u."requestId" = a."requestId"
        )` : Prisma.empty;
    const rows = await db.$queryRaw`
        SELECT DISTINCT "productId" FROM "ShopUnitReceipt"
        WHERE "businessProfileId" = ${shop} AND "productId" IN (${Prisma.join(ids)})
        ${incoming}`;
    return new Set(rows.map(row => row.productId));
}

// Caller has written the order and its lines inside the transaction. Lock the
// same shelf rows as dispatch before locking any receipt. Never guess a size
// from scan order: receiving has no reliable serial-to-size mapping yet.
async function record(tx, { businessProfileId: shop, locationId, orderId, items, impersonating }) {
    const cap = await capability(tx);
    const tracked = await requirements(tx, shop, items.map(line => line.productId), cap);
    const selected = new Map();
    for (const line of items) {
        const ids = keys(line);
        if (!ids.length && !tracked.has(line.productId)) continue;
        checkAccess(ready(cap), impersonating);
        if (!ids.length) required();
        if (!line.id || !locationId || line.trackedStockQty == null) unavailable();
        if (line.size != null) {
            throw new TillUnitError(400, 'INVALID_TILL_SERIALS', 'This serial has no verified size. Check the original stock record.');
        }
        for (const id of ids) {
            if (selected.has(id) || selected.size >= 100) invalid();
            selected.set(id, line);
        }
    }
    if (!selected.size) return 0;
    const lines = [...new Set(selected.values())];
    const stored = await tx.$queryRaw`
        SELECT i.id, i."productId", i.quantity FROM "BusinessOrderItem" i
        JOIN "BusinessOrder" o ON o.id = i."orderId"
        JOIN "BusinessProduct" p ON p.id = i."productId" AND p."businessProfileId" = o."businessProfileId"
        WHERE o.id = ${orderId} AND o."businessProfileId" = ${shop} AND o."locationId" = ${locationId}
        AND i.id IN (${Prisma.join(lines.map(line => line.id))})
        AND p."locationId" = ${locationId} AND p."stockQty" IS NOT NULL AND p."sizeStock" IS NULL
        ORDER BY p.id FOR UPDATE OF p`;
    if (stored.length !== lines.length || lines.some(line => !stored.some(row =>
        row.id === line.id && row.productId === line.productId && row.quantity === line.quantity))) unavailable();
    const ids = [...selected.keys()].sort();
    const units = await lockUnits(tx, shop, ids);
    if (units.length !== ids.length || units.some(unit => unit.locationId !== locationId
        || selected.get(unit.serialKey)?.productId !== unit.productId)) unavailable();
    if (await hasSoldUnit(tx, shop, ids)) unavailable();
    const rows = ids.map(id => Prisma.sql`(${shop}, ${id}, ${selected.get(id).id}, ${locationId})`);
    const count = await tx.$executeRaw`
        INSERT INTO "ShopSaleUnit" ("businessProfileId", "serialKey", "orderItemId", "locationId")
        VALUES ${Prisma.join(rows)} ON CONFLICT DO NOTHING`;
    if (count !== ids.length) unavailable();
    return count;
}

// A monetary reversal alone never makes an item available. The caller has
// locked the original order and, for a new reversal, restored each shelf in
// this same transaction. Verify the clerk's rescan before releasing a claim.
// Replay checks only the original order even if that unit was since resold.
async function release(tx, { businessProfileId: shop, orderId, locationId, serialNumbers,
    expectedCount, restoredProductIds, already = false, impersonating }) {
    const ids = normalize(serialNumbers, 100);
    const cap = await capability(tx);
    if (!cap.sales && !expectedCount && !ids.length) return 0;
    if (!cap.sales) checkAccess(false, impersonating);
    const rows = await tx.$queryRaw`
        SELECT u."serialKey", u.active, u."locationId", i."productId"
        FROM "ShopSaleUnit" u JOIN "BusinessOrderItem" i ON i.id = u."orderItemId"
        WHERE u."businessProfileId" = ${shop} AND i."orderId" = ${orderId}
        ORDER BY u."serialKey"`;
    if (!rows.length && !expectedCount && !ids.length) return 0;
    checkAccess(ready(cap), impersonating);
    if (!ids.length) required();
    const scanned = new Set(ids);
    if (!locationId || rows.length !== expectedCount || rows.length !== ids.length
        || rows.some(row => row.locationId !== locationId || !scanned.has(row.serialKey)
            || row.active !== (already ? null : true))) unavailable();
    if (already) return rows.length;
    const restored = new Set(restoredProductIds);
    const products = new Map(rows.map(row => [row.serialKey, row.productId]));
    const units = await lockUnits(tx, shop, ids);
    if (units.length !== ids.length || units.some(unit => !restored.has(unit.productId)
        || unit.locationId !== locationId || products.get(unit.serialKey) !== unit.productId)) unavailable();
    const count = await tx.$executeRaw`
        UPDATE "ShopSaleUnit" u SET active = NULL, "returnedAt" = CURRENT_TIMESTAMP
        FROM "BusinessOrderItem" i JOIN "BusinessProduct" p ON p.id = i."productId"
        WHERE u."orderItemId" = i.id AND i."orderId" = ${orderId} AND u."businessProfileId" = ${shop}
        AND p."businessProfileId" = ${shop} AND p."locationId" = ${locationId}
        AND p."stockQty" IS NOT NULL AND p."sizeStock" IS NULL AND u.active IS TRUE`;
    if (count !== ids.length) unavailable();
    return count;
}

module.exports = { TillUnitError, enabled, requirements, keys, record, release };
