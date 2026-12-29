'use strict';

const { Prisma } = require('@prisma/client');
const { AWAITING_HANDOVER } = require('./stockReservationService');

function badPage() {
    return Object.assign(new Error('Choose a shorter search or start again from the first page.'), {
        statusCode: 400, code: 'INVALID_STOCK_PAGE',
    });
}

// Name and id keep equal names together and allow a deleted anchor to be
// skipped. A cursor only positions the page. It never supplies its business.
function pageOf(query, businessProfileId) {
    const { q = '', limit = '25', cursor } = query;
    if (typeof q !== 'string' || q.length > 100 || q.includes('\0') ||
        typeof limit !== 'string' || !/^(?:[1-9]|[1-4][0-9]|50)$/.test(limit)) throw badPage();
    const search = q.trim();
    if (cursor === undefined) return { search, take: Number(limit) };
    try {
        if (typeof cursor !== 'string' || !/^[\w-]{1,3072}$/.test(cursor)) throw badPage();
        const row = JSON.parse(Buffer.from(cursor, 'base64url').toString());
        if (!Array.isArray(row) || row.length !== 4 || row[0] !== businessProfileId || row[1] !== search ||
            typeof row[2] !== 'string' || row[2].length > 400 || row[2].includes('\0') ||
            typeof row[3] !== 'string' || !row[3] || row[3].length > 200 || row[3].includes('\0')) throw badPage();
        return { search, take: Number(limit), name: row[2], id: row[3] };
    } catch {
        throw badPage();
    }
}

function units(value) {
    if (value == null) return null;
    const n = Number(value);
    return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

// One statement gives staff the available, held and incoming units as of
// the same instant. Sum each source independently to avoid multiplying
// deliveries by reservations. No prices, supplier names or customer data.
async function stockOverview(prisma, businessProfileId, query) {
    const { search, take, name, id } = pageOf(query, businessProfileId);
    const after = id ? Prisma.sql`AND (p.name, p.id) > (${name}, ${id})` : Prisma.empty;
    const match = search ? Prisma.sql`AND (
        strpos(lower(p.name), lower(${search})) > 0 OR
        strpos(lower(p.sku), lower(${search})) > 0 OR p.barcode = ${search}
    )` : Prisma.empty;
    const rows = await prisma.$queryRaw`
        WITH page AS (
            SELECT p.id, p.name, p.sku, p."stockQty"
            FROM "BusinessProduct" p
            WHERE p."businessProfileId" = ${businessProfileId}
              AND p."isActive" AND p."stockQty" IS NOT NULL
              ${after} ${match}
            ORDER BY p.name, p.id LIMIT ${take + 1}
        ), held AS (
            SELECT i."productId", SUM(i.quantity) AS units
            FROM "BusinessOrderItem" i
            JOIN page p ON p.id = i."productId"
            JOIN "BusinessOrder" o ON o.id = i."orderId"
            WHERE o."businessProfileId" = ${businessProfileId}
              AND i."stockReserved" AND o.status::text IN (${Prisma.join(AWAITING_HANDOVER)})
              AND o."deliveredAt" IS NULL AND o."shopStage" IS DISTINCT FROM 'HANDED_OVER'
            GROUP BY i."productId"
        ), open_lines AS (
            SELECT i."productId", o.status, o."expectedDate",
                (i.quantity::numeric - i."receivedQty") * COALESCE(i."unitsPerPack", 1) AS units,
                i.quantity > 0 AND i."receivedQty" BETWEEN 0 AND i.quantity AND COALESCE(i."unitsPerPack", 1) > 0 AS valid
            FROM "PurchaseOrderItem" i
            JOIN page p ON p.id = i."productId"
            JOIN "PurchaseOrder" o ON o.id = i."purchaseOrderId"
            WHERE o."businessProfileId" = ${businessProfileId} AND o.status IN ('DRAFT', 'SUBMITTED')
        ), incoming AS (
            -- Keep drafts in the original total, but only submitted deliveries
            -- can be late. Today is still on time throughout the Ghana day.
            SELECT "productId", SUM(units) AS units, BOOL_AND(valid) AS valid,
                SUM(units) FILTER (WHERE status = 'DRAFT') AS draft,
                SUM(units) FILTER (WHERE status = 'SUBMITTED' AND "expectedDate" IS NULL) AS undated,
                SUM(units) FILTER (WHERE status = 'SUBMITTED' AND
                    "expectedDate" < date_trunc('day', CURRENT_TIMESTAMP AT TIME ZONE 'UTC')) AS overdue
            FROM open_lines GROUP BY "productId"
        )
        SELECT p.*, COALESCE(h.units, 0) AS "reservedQty",
            CASE WHEN NOT d.valid THEN NULL ELSE COALESCE(d.units, 0) END AS "incomingQty",
            COALESCE(d.draft, 0) AS "draftIncomingQty", COALESCE(d.undated, 0) AS "undatedIncomingQty",
            COALESCE(d.overdue, 0) AS "overdueIncomingQty"
        FROM page p
        LEFT JOIN held h ON h."productId" = p.id
        LEFT JOIN incoming d ON d."productId" = p.id
        ORDER BY p.name, p.id`;
    const items = rows.slice(0, take).map(row => {
        const incomingQty = units(row.incomingQty);
        return {
            id: row.id, name: row.name, sku: row.sku, stockQty: units(row.stockQty),
            reservedQty: units(row.reservedQty), incomingQty,
            draftIncomingQty: incomingQty === null ? null : units(row.draftIncomingQty),
            undatedIncomingQty: incomingQty === null ? null : units(row.undatedIncomingQty),
            overdueIncomingQty: incomingQty === null ? null : units(row.overdueIncomingQty),
        };
    });
    const last = items.at(-1);
    const nextCursor = rows.length > take
        ? Buffer.from(JSON.stringify([businessProfileId, search, last.name, last.id])).toString('base64url')
        : null;
    return { businessProfileId, items, nextCursor };
}

module.exports = { stockOverview };
