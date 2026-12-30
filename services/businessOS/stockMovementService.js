'use strict';

// =============================================================================
// SHOP STOCK MOVEMENTS: what went out, what came in, and who counted.
//
// The history is READ from the rows that moved the stock; there is no second
// ledger that could disagree with them. One document line is one movement:
//
//   SALE_TILL     a completed till sale. The order, its lines and the stock
//                 decrement commit in one transaction (posOrderService).
//   SALE_APP      an app order. The reservation trigger takes tracked stock as
//                 each line is written (infra/install-retail-checkout-integrity)
//                 and marks it "stockReserved". While the order is unpaid the
//                 units are held, not sold: `held: true`.
//   ORDER_RETURN  an app order that ended before hand-over. The release trigger
//                 puts its units back once. A refund after hand-over is not one.
//   RECEIPT       a purchase order received from a supplier.
//   COUNT         a reconciled stock count.
//   ADJUST        a figure typed in by staff (the product's save, or PATCH
//                 /retail/products/:id/barcode), or goods that came back or were
//                 handed out for an order (services/shopStock), with its `ref`.
//
// Receipts, counts and adjustments also write an append-only AuditLog row in
// the SAME transaction as the stock write: who did it, and the figure before
// and after. An adjustment has no document of its own, so that row is the
// movement; one made before this file existed was never recorded.
//
// `effect` says what the line did to the product's own figure, only as far as
// the rows prove it:
//   APPLIED       the figure moved
//   NOT_TRACKED   the product was not being counted, so nothing moved
//   NOT_LINKED    the purchase order line names no product of this business
//   UNKNOWN       the row does not say (older sales and receipts, and orders
//                 whose hold has since been closed)
//
// Quantities are whole units. A purchase order line made in packs (5 packs of
// 24) is its units, 120, and `packs` says how it was ordered; every other line
// has `packs: null`. Nothing here carries money or the customer.
// =============================================================================

const { Prisma } = require('@prisma/client');
const { audit } = require('../../utils/audit');
const { unitsOf } = require('../retailCostService');
const { TILL_ORDER_REF_PREFIX, isTillOrder, excludingTillOrders } = require('../../src/lib/tillOrder');

const DEFAULT_LIMIT = 30;
const MAX_LIMIT = 50;
// No single movement carries more than this many lines. Receipts can continue on the next page.
const MAX_LINES = 50;

const AUDIT = Object.freeze({
    RECEIPT: { action: 'RETAIL_STOCK_RECEIVED', targetType: 'RETAIL_PURCHASE_ORDER' },
    COUNT: { action: 'RETAIL_STOCK_COUNTED', targetType: 'RETAIL_STOCK_COUNT' },
    // A count line counted again against a newer figure. No stock moves, so it is not in the history.
    RECOUNT: { action: 'RETAIL_STOCK_LINE_RECOUNTED', targetType: 'RETAIL_STOCK_COUNT' },
    ADJUST: { action: 'RETAIL_STOCK_ADJUSTED', targetType: 'RETAIL_STOCK' },
});

const badRequest = (message) => Object.assign(new Error(message), { statusCode: 400, code: 'INVALID_STOCK_MOVEMENT_QUERY' });

// ── Writing ──────────────────────────────────────────────────────────────────

/** The business's own products among `ids`, locked in id order until the transaction ends. */
async function lockProducts(tx, businessProfileId, ids) {
    const wanted = [...new Set(ids.filter(Boolean))];
    if (wanted.length === 0) return new Map();
    const rows = await tx.$queryRaw`
        SELECT id, name, "stockQty", "sizeStock", "locationId" FROM "BusinessProduct"
        WHERE "businessProfileId" = ${businessProfileId} AND id IN (${Prisma.join(wanted)})
        ORDER BY id FOR UPDATE`;
    return new Map(rows.map((r) => [r.id, r]));
}

/**
 * The record of a receipt, count or adjustment, inside the caller's stock
 * transaction. It throws when it cannot be written, so stock never moves
 * without it.
 */
const recordStockChange = (tx, kind, { businessProfileId, actor, targetId, metadata, ipAddress }) => audit(tx, {
    actorId: actor?.id,
    actorName: actor?.username,
    action: AUDIT[kind].action,
    targetType: AUDIT[kind].targetType,
    targetId,
    metadata: { ...metadata, businessProfileId },
    ipAddress,
}, { throwOnError: true });

// ── Reading ──────────────────────────────────────────────────────────────────

const photoOf = (product) => {
    const urls = Array.isArray(product?.imageUrls) ? product.imageUrls : [];
    return urls.find((u) => typeof u === 'string' && /^https:\/\//i.test(u)) || null;
};

const PRODUCT_SELECT = { id: true, name: true, imageUrls: true };
const ORDER_SELECT = (lineWhere) => ({
    id: true, orderRef: true, status: true, createdAt: true, cancelledAt: true, updatedAt: true,
    _count: { select: { items: lineWhere ? { where: lineWhere } : true } },
    items: {
        ...(lineWhere ? { where: lineWhere } : {}),
        take: MAX_LINES, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        select: { id: true, productId: true, name: true, quantity: true, product: { select: PRODUCT_SELECT } },
    },
});

// A short delivery records a positive receipt for at least one item. Before
// partial deliveries were supported, quantities stayed zero on the entire
// document. Test that exception against the full order, even in a product view.
const receivedLines = lineWhere => ({
    ...lineWhere,
    OR: [
        { receivedQty: { gt: 0 } },
        { receivedQty: 0, purchaseOrder: { is: { items: { none: { receivedQty: { gt: 0 } } } } } },
    ],
});

const ENDED = ['CANCELLED', 'REFUNDED'];

/**
 * The sources, in the order that breaks a tie on time. Each is one table read
 * newest first by its own time column, so a page never needs the others' rows.
 */
const SOURCES = [
    {
        type: 'SALE', model: 'businessOrder', time: 'createdAt',
        where: ({ bp, lineWhere }) => ({
            businessProfileId: bp, items: { some: lineWhere || {} },
            // A till sale that was undone was still a sale; what came back is an ADJUST after it.
            OR: [{ orderRef: { startsWith: TILL_ORDER_REF_PREFIX }, OR: [{ status: 'COMPLETED' }, { cancelReason: 'TILL_UNDONE' }] }, excludingTillOrders()],
        }),
        query: ({ lineWhere }) => ({ select: ORDER_SELECT(lineWhere) }),
        shape: shapeSale,
    },
    {
        type: 'SALE', model: 'businessOrder', time: 'cancelledAt',
        where: ({ bp, lineWhere }) => ({
            businessProfileId: bp, items: { some: lineWhere || {} },
            status: { in: ENDED }, deliveredAt: null, completedAt: null, ...excludingTillOrders(),
        }),
        query: ({ lineWhere }) => ({ select: ORDER_SELECT(lineWhere) }),
        shape: shapeReturn,
    },
    {
        // A refund through the escrow stamps no time of its own; the order's
        // last change is the closest the row has.
        type: 'SALE', model: 'businessOrder', time: 'updatedAt',
        where: ({ bp, lineWhere }) => ({
            businessProfileId: bp, items: { some: lineWhere || {} },
            status: { in: ENDED }, cancelledAt: null, deliveredAt: null, completedAt: null, ...excludingTillOrders(),
        }),
        query: ({ lineWhere }) => ({ select: ORDER_SELECT(lineWhere) }),
        shape: shapeReturn,
    },
    {
        type: 'RECEIPT', model: 'purchaseOrder', time: 'receivedDate',
        where: ({ bp, lineWhere }) => ({ businessProfileId: bp, status: 'RECEIVED', items: { some: receivedLines(lineWhere) } }),
        query: ({ lineWhere }, skip = 0) => ({ select: {
            id: true, poNumber: true, receivedDate: true, supplier: { select: { name: true } },
            _count: { select: { items: { where: receivedLines(lineWhere) } } },
            items: {
                where: receivedLines(lineWhere),
                skip, take: MAX_LINES, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
                select: { id: true, productId: true, productName: true, quantity: true, receivedQty: true, unitsPerPack: true },
            },
        } }),
        shape: shapeReceipt,
    },
    {
        type: 'COUNT', model: 'stockCount', time: 'reconciledAt',
        where: ({ bp, lineWhere }) => ({ businessProfileId: bp, status: 'RECONCILED', items: { some: { ...lineWhere, countedQty: { not: null } } } }),
        query: ({ lineWhere }) => ({ select: {
            id: true, countNumber: true, reconciledAt: true,
            _count: { select: { items: { where: { ...lineWhere, countedQty: { not: null } } } } },
            items: {
                where: { ...lineWhere, countedQty: { not: null } },
                take: MAX_LINES, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
                select: { id: true, productId: true, countedQty: true },
            },
        } }),
        shape: shapeCount,
    },
    {
        type: 'COUNT', model: 'auditLog', time: 'createdAt',
        where: ({ bp, productId }) => ({
            targetType: AUDIT.ADJUST.targetType, targetId: bp, action: AUDIT.ADJUST.action,
            ...(productId ? { metadata: { path: ['productId'], equals: productId } } : {}),
        }),
        query: () => ({ select: { id: true, actorName: true, createdAt: true, metadata: true } }),
        shape: shapeAdjust,
    },
];

const MOVEMENT_TYPES = [...new Set(SOURCES.map((s) => s.type))];

const encodeCursor = ({ at, rank, id }, offset) =>
    Buffer.from(`${at.getTime()}|${rank}|${id}${offset ? '|' + offset : ''}`).toString('base64url');

function decodeCursor(cursor) {
    if (cursor === undefined || cursor === null || cursor === '') return null;
    const [ms, rank, id, part, ...extra] = Buffer.from(String(cursor), 'base64url').toString('utf8').split('|');
    const at = new Date(Number(ms));
    if (!/^\d+$/.test(ms) || !/^\d$/.test(rank || '') || !SOURCES[Number(rank)] || !id || Number.isNaN(at.getTime())) {
        throw badRequest('That page of the stock history does not exist.');
    }
    if (part !== undefined && (extra.length || SOURCES[Number(rank)].type !== 'RECEIPT' ||
        !/^[1-9]\d*$/.test(part) || Number(part) > 2147483647 || Number(part) % MAX_LINES !== 0)) {
        throw badRequest('That page of the stock history does not exist.');
    }
    return { at, rank: Number(rank), id, offset: Number(part || 0) };
}

/** What comes after the cursor in this source; newest first, ties by source then id. */
function afterCursor(source, rank, cursor) {
    // A null time sorts first in a descending read, so it is always excluded.
    if (!cursor) return { [source.time]: { not: null } };
    if (rank < cursor.rank) return { [source.time]: { lt: cursor.at } };
    if (rank > cursor.rank) return { [source.time]: { lte: cursor.at } };
    return { OR: [{ [source.time]: { lt: cursor.at } }, { [source.time]: cursor.at, id: { lt: cursor.id } }] };
}

/** createdAt and updatedAt are never null, and Prisma refuses the question. */
const REQUIRED_TIMES = new Set(['createdAt', 'updatedAt']);

/**
 * A page of the business's stock movements, newest first. `productId` narrows
 * it to one product (and to that product's lines); `type` to SALE (with the
 * orders that came back), RECEIPT or COUNT (with adjustments).
 */
async function listStockMovements(prisma, { businessProfileId, productId, type, limit, cursor, allowSerials = false } = {}) {
    if (!businessProfileId) throw new Error('businessProfileId is required.');
    if (type !== undefined && !MOVEMENT_TYPES.includes(type)) throw badRequest(`type must be one of ${MOVEMENT_TYPES.join(', ')}.`);
    if (productId !== undefined && (typeof productId !== 'string' || !productId)) throw badRequest('productId must be one product id.');
    const take = Math.min(Math.max(parseInt(limit, 10) || DEFAULT_LIMIT, 1), MAX_LIMIT);
    const from = decodeCursor(cursor);
    const scope = { bp: businessProfileId, productId, lineWhere: productId ? { productId } : null };

    const pages = await Promise.all(SOURCES.map(async (source, rank) => {
        if (type && source.type !== type) return [];
        const position = !from && REQUIRED_TIMES.has(source.time) ? [] : [afterCursor(source, rank, from)];
        const rows = await prisma[source.model].findMany({
            where: { AND: [source.where(scope), ...position] },
            orderBy: [{ [source.time]: 'desc' }, { id: 'desc' }],
            take: take + 1,
            ...source.query(scope),
        });
        return rows.map((row) => ({ source, rank, row, id: row.id, at: row[source.time] }));
    }));

    const merged = pages.flat().sort((a, b) => (b.at - a.at) || (a.rank - b.rank) || (a.id < b.id ? 1 : -1));
    // A receipt is immutable once received. Resume only that receipt at its
    // next line, retaining the same shop and product filters. All other sources
    // still start strictly after the document in the ordinary timeline.
    if (from?.offset && (!type || type === 'RECEIPT')) {
        const source = SOURCES[from.rank];
        const [row] = await prisma.purchaseOrder.findMany({
            where: { ...source.where(scope), id: from.id, receivedDate: from.at },
            take: 1,
            ...source.query(scope, from.offset),
        });
        if (row?.items.length) merged.unshift({ ...from, source, row });
    }
    const page = [];
    let nextOffset = 0;
    for (const entry of merged.slice(0, take)) {
        page.push(entry);
        if (entry.source.type !== 'RECEIPT') continue;
        const seen = (entry.offset || 0) + entry.row.items.length;
        if (seen < entry.row._count.items && entry.row.items.length === MAX_LINES) {
            nextOffset = seen;
            break;
        }
    }
    const facts = await factsFor(prisma, businessProfileId, page);
    // Only read evidence for receipt lines visible on this page. Older
    // deliveries never need the register, including before migration.
    const traced = new Map();
    for (const { source, row } of page) {
        if (source.type !== 'RECEIPT') continue;
        const visible = new Set(row.items.map(item => item.id));
        for (const item of facts.records.get(row.id)?.metadata?.lines || []) {
            const trace = item.receiptTrace;
            if (!trace) continue;
            delete trace.serialNumbers;
            if (allowSerials && visible.has(item.itemId) && trace.serialCount > 0) traced.set(item.itemId, trace);
            else delete trace.serialCount;
        }
    }
    if (traced.size) {
        const labels = await prisma.$queryRaw`
            SELECT "purchaseOrderItemId", "serialNumber", position
            FROM "ShopUnitReceipt" WHERE "businessProfileId" = ${businessProfileId}
            AND "purchaseOrderItemId" IN (${Prisma.join([...traced.keys()])})
            ORDER BY "purchaseOrderItemId", position`;
        for (const label of labels) {
            const trace = traced.get(label.purchaseOrderItemId);
            if (trace) (trace.serialNumbers ??= []).push(label.serialNumber);
        }
        for (const trace of traced.values()) {
            if (trace.serialNumbers?.length !== trace.serialCount) delete trace.serialNumbers;
            delete trace.serialCount;
        }
    }
    const hasMore = nextOffset > 0 || merged.length > page.length;
    return {
        movements: page.map(({ source, row, at, offset }) => source.shape(row, at, facts, offset)),
        hasMore,
        nextCursor: hasMore ? encodeCursor(page[page.length - 1], nextOffset) : null,
    };
}

/** What the page's own rows do not carry: holds, what the till took, who did it, and pictures. */
async function factsFor(prisma, businessProfileId, page) {
    const of = (model) => page.filter((p) => p.source.model === model).map((p) => p.row);
    const orders = of('businessOrder');
    const appIds = [...new Set(orders.filter((o) => !isTillOrder(o)).map((o) => o.id))];
    const tillIds = orders.filter(isTillOrder).map((o) => o.id);
    const documents = [...of('purchaseOrder'), ...of('stockCount')];
    // Order lines bring their product with them; these rows hold only its id.
    const productIds = [...new Set([
        ...documents.flatMap((d) => d.items.map((i) => i.productId)),
        ...of('auditLog').map((a) => a.metadata?.productId),
    ].filter(Boolean))];

    const [reserved, ledger, records, products] = await Promise.all([
        // stockReserved belongs to the trigger, not to the Prisma model.
        appIds.length ? prisma.$queryRaw`
            SELECT id FROM "BusinessOrderItem"
            WHERE "orderId" IN (${Prisma.join(appIds)}) AND "stockReserved" = TRUE` : [],
        tillIds.length ? prisma.businessLedgerEntry.findMany({
            where: { businessProfileId, sourceType: 'POS_SALE', sourceId: { in: tillIds }, reversalOfId: null },
            select: { sourceId: true, metadata: true },
        }) : [],
        documents.length ? prisma.auditLog.findMany({
            where: {
                targetType: { in: [AUDIT.RECEIPT.targetType, AUDIT.COUNT.targetType] },
                targetId: { in: documents.map((d) => d.id) },
                action: { in: [AUDIT.RECEIPT.action, AUDIT.COUNT.action] },
            },
            select: { targetId: true, actorName: true, metadata: true },
        }) : [],
        productIds.length ? prisma.businessProduct.findMany({
            where: { businessProfileId, id: { in: productIds } }, select: PRODUCT_SELECT,
        }) : [],
    ]);
    return {
        reserved: new Set(reserved.map((r) => r.id)),
        till: new Map(ledger.map((l) => [l.sourceId, l.metadata])),
        records: new Map(records.map((r) => [r.targetId, r])),
        products: new Map(products.map((p) => [p.id, p])),
    };
}

const line = (fields) => ({ productId: null, name: null, photoUrl: null, change: null, before: null, after: null, packs: null, effect: 'UNKNOWN', ...fields });
const movement = (fields) => ({ ref: null, held: false, supplier: null, by: null, ...fields, at: fields.at.toISOString() });

function saleLines(order, sign, effectOf) {
    return order.items.map((item) => line({
        productId: item.productId, name: item.name, photoUrl: photoOf(item.product),
        change: sign * item.quantity, effect: effectOf(item),
    }));
}

function shapeSale(order, at, facts) {
    const till = isTillOrder(order);
    const taken = facts.till.get(order.id)?.stockTakenFor;
    const effectOf = (item) => {
        if (till) return Array.isArray(taken) ? (taken.includes(item.productId) ? 'APPLIED' : 'NOT_TRACKED') : 'UNKNOWN';
        if (facts.reserved.has(item.id)) return 'APPLIED';
        // Ending an order clears the mark, whether or not it was ever set.
        return ENDED.includes(order.status) ? 'UNKNOWN' : 'NOT_TRACKED';
    };
    return movement({
        id: `sale:${order.id}`, kind: till ? 'SALE_TILL' : 'SALE_APP', at, ref: order.orderRef,
        held: !till && order.status === 'AWAITING_PAYMENT',
        lineCount: order._count.items, lines: saleLines(order, -1, effectOf),
    });
}

function shapeReturn(order, at) {
    return movement({
        id: `return:${order.id}`, kind: 'ORDER_RETURN', at, ref: order.orderRef,
        lineCount: order._count.items, lines: saleLines(order, 1, () => 'UNKNOWN'),
    });
}

function shapeReceipt(po, at, facts, offset = 0) {
    const record = facts.records.get(po.id);
    const recorded = new Map((record?.metadata?.lines || []).map((l) => [l.itemId, l]));
    // What was ordered and did not come is not a movement.
    const absent = new Set(record?.metadata?.didNotCome || []);
    return movement({
        id: offset ? `receipt:${po.id}:${offset}` : `receipt:${po.id}`,
        kind: 'RECEIPT', at, ref: po.poNumber, supplier: po.supplier?.name || null,
        ...(offset ? { lineOffset: offset, documentLineCount: po._count.items } : {}),
        by: record?.actorName || null, lineCount: po._count.items - offset - po.items.filter((item) => absent.has(item.id)).length,
        lines: po.items.filter((item) => !absent.has(item.id)).map((item) => {
            // An order received before 26 Dec 2026 does not say how much came: then all of it did.
            const quantity = item.receivedQty || item.quantity;
            const known = recorded.get(item.id);
            const product = facts.products.get(item.productId);
            let effect = 'UNKNOWN';
            if (!item.productId || (record && !known)) effect = 'NOT_LINKED';
            else if (known) effect = known.before === null ? 'NOT_TRACKED' : 'APPLIED';
            return line({
                productId: product ? item.productId : null, name: item.productName, photoUrl: photoOf(product),
                ...(known?.receiptTrace ? { receiptTrace: known.receiptTrace } : {}),
                change: unitsOf({ ...item, quantity }), packs: item.unitsPerPack ? { count: quantity, size: item.unitsPerPack } : null,
                before: known?.before ?? null, after: known?.after ?? null, effect,
            });
        }),
    });
}

function shapeCount(count, at, facts) {
    const record = facts.records.get(count.id);
    const recorded = new Map((record?.metadata?.lines || []).map((l) => [l.itemId, l]));
    return movement({
        id: `count:${count.id}`, kind: 'COUNT', at, ref: count.countNumber,
        by: record?.actorName || null, lineCount: count._count.items,
        lines: count.items.map((item) => {
            const product = facts.products.get(item.productId);
            const before = recorded.get(item.id)?.before ?? null;
            return line({
                productId: product ? item.productId : null, name: product?.name || recorded.get(item.id)?.name || null,
                photoUrl: photoOf(product), before, after: item.countedQty,
                change: before === null ? null : item.countedQty - before, effect: 'APPLIED',
            });
        }),
    });
}

function shapeAdjust(row, at, facts) {
    const { productId, name, before = null, after = null } = row.metadata || {};
    const product = facts.products.get(productId);
    return movement({
        ...(['DISPATCH', 'RECEIVE', 'RETURN'].includes(row.metadata?.transferKind) ? { transferKind: row.metadata.transferKind } : {}),
        id: `adjust:${row.id}`, kind: 'ADJUST', at, ref: row.metadata?.orderRef || null, by: row.actorName || null, lineCount: 1,
        lines: [line({
            productId: product ? productId : null, name: name || product?.name || null, photoUrl: photoOf(product),
            before, after, change: before === null || after === null ? null : after - before, effect: 'APPLIED',
        })],
    });
}

// Each line holds the figure it was counted against. A sale, return, delivery
// or correction since then makes an absolute replacement unsafe, and so does a
// product whose stock is no longer tracked: null is not 0.
function assertCurrentCount(items, locked) {
    const changed = items.filter((item) => {
        if (item.countedQty == null) return false;
        const current = locked.get(item.productId);
        // Missing or foreign products are handled by the scoped write.
        return current && current.stockQty !== item.systemQty;
    });
    if (changed.length === 0) return;
    const names = changed.slice(0, 3).map((item) => locked.get(item.productId).name).filter(Boolean).join(', ');
    const more = names && changed.length > 3 ? ` and ${changed.length - 3} more` : '';
    throw Object.assign(new Error(
        `Stock moved after ${changed.length === 1 ? 'this product was' : 'these products were'} counted${names ? `: ${names}${more}` : ''}. Count again before reconciling. No quantities were changed.`,
    ), { statusCode: 409, code: 'STOCK_COUNT_CHANGED' });
}

module.exports = { assertCurrentCount, listStockMovements, lockProducts, photoOf, recordStockChange, MOVEMENT_TYPES };
