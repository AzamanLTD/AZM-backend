'use strict';

// =============================================================================
// STOCK COUNTS: a counted figure only ever replaces the stock it was counted
// against.
//
// Each line keeps `systemQty`, the product's own figure when the line was
// counted. Reconciling writes a line only while the product still has that
// figure. When a sale, a return, a delivery or a correction moved it since, the
// line is refused and has to be counted again; the other lines keep their
// counts, and nothing is written until every counted line is current.
//
// Counting again is explicit: the caller sends the new count together with
// `systemQty`, the figure the person was shown. It becomes the line's figure
// only if the product has it at that moment, and what it replaced is written to
// the audit log. A caller that sends no `systemQty` counts against the figure
// the line already has.
//
// A line is one figure, so a product counted by size (services/sizeStock) is not in
// a new count, and one that became so since is refused (COUNTED_BY_SIZE).
//
// Every write locks the count first and the products second, so a line cannot
// change while its count is being applied, and a count is applied once.
// =============================================================================

const { lockWorkAuthority } = require('../access/lockWorkAuthority');
const stockMovements = require('./stockMovementService');
const { reservedLookup } = require('./stockReservationService');
const { MAX_STOCK_QTY } = require('../productStockDisplay');
const { refuseOneFigure } = require('../sizeStock');

const refusal = (statusCode, message, code) => Object.assign(new Error(message), { statusCode, ...(code ? { code } : {}) });
const reviewChanged = () => refusal(409, 'The count changed. Go back and review the latest figures before applying them.', 'STOCK_COUNT_REVIEW_CHANGED');
const isCounted = (item) => item.countedQty !== null && item.countedQty !== undefined;

/** A whole number of units, sent as a number or as its digits. */
function wholeUnits(value, field) {
    const n = typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value) : value;
    if (!Number.isInteger(n) || n < 0 || n > MAX_STOCK_QTY) {
        throw refusal(400, `${field} must be a whole number from 0 to ${MAX_STOCK_QTY}.`, 'INVALID_STOCK_COUNT');
    }
    return n;
}

/** This business's count, locked until the transaction ends; null when it has no such count. */
async function lockCount(tx, businessProfileId, id) {
    const rows = await tx.$queryRaw`
        SELECT id, status FROM "StockCount"
        WHERE id = ${id} AND "businessProfileId" = ${businessProfileId} FOR UPDATE`;
    return rows[0] || null;
}

/**
 * How a line stands against the product now: SAME, CHANGED (count it again),
 * NOT_TRACKED (the product is no longer counted) or MISSING (it is gone).
 */
function lineState(item, product) {
    if (!product) return 'MISSING';
    if (product.stockQty === null || product.stockQty === undefined) return 'NOT_TRACKED';
    return product.stockQty === item.systemQty ? 'SAME' : 'CHANGED';
}

/**
 * The latest counts. An open count's lines also say which product it is, what
 * it has now, and `reservedQty`: units set aside for orders awaiting handover, already off
 * the system figure, so they are left out of the count (null when unknown).
 */
async function listStockCounts(prisma, businessProfileId) {
    const counts = await prisma.stockCount.findMany({
        where: { businessProfileId }, include: { items: true }, orderBy: { createdAt: 'desc' }, take: 50,
    });
    // Recent history must not displace an unfinished colleague's count.
    if (counts.length === 50) {
        const older = await prisma.stockCount.findMany({
            where: { businessProfileId, status: { in: ['OPEN', 'COUNTED'] }, id: { notIn: counts.map(c => c.id) } },
            include: { items: true }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        });
        counts.push(...older);
    }
    const open = counts.filter((c) => c.status !== 'RECONCILED');
    const ids = [...new Set(open.flatMap((c) => c.items.map((i) => i.productId)))];
    if (ids.length === 0) return counts;
    const products = new Map((await prisma.businessProduct.findMany({
        where: { businessProfileId, id: { in: ids } }, select: { id: true, name: true, imageUrls: true, stockQty: true },
    })).map((p) => [p.id, p]));
    const reservedOf = await reservedLookup(prisma, { businessProfileId });
    return counts.map((c) => (c.status === 'RECONCILED' ? c : {
        ...c,
        items: c.items.map((item) => {
            const product = products.get(item.productId);
            return { ...item, name: product?.name ?? null, photoUrl: stockMovements.photoOf(product), currentQty: product?.stockQty ?? null, stockState: lineState(item, product), reservedQty: reservedOf(product) };
        }),
    }));
}

/** Records, replaces or (with a null `countedQty`) takes back one line's count. */
async function recordCountLine(prisma, { businessProfileId, countId, itemId, countedQty, systemQty, expectedCountedQty, notes, actor, context, ipAddress }) {
    const counted = countedQty === null || countedQty === undefined ? null : wholeUnits(countedQty, 'countedQty');
    const seen = systemQty === null || systemQty === undefined ? null : wholeUnits(systemQty, 'systemQty');

    return prisma.$transaction(async (tx) => {
        const count = await lockCount(tx, businessProfileId, countId);
        const item = count && await tx.stockCountItem.findFirst({ where: { id: itemId, stockCountId: countId } });
        if (!item) throw refusal(404, 'Stock count item not found.');
        // r32/H: a reconciled count is a settled record. Counting into it
        // afterwards would diverge from the stock that was applied.
        if (count.status === 'RECONCILED') throw refusal(400, 'This stock count has already been reconciled.');
        if (expectedCountedQty !== undefined && item.countedQty !== expectedCountedQty) throw reviewChanged();
        // Follow the transfer lock order. The document is held first,
        // then the current grants, and only then the affected products.
        await lockWorkAuthority(tx, { actor, context, businessProfileId, locationId: null, right: 'retail.manage', method: 'PATCH' });
        // A line edit invalidates offers made against an earlier count.
        // The parent row is already locked and both changes commit together.
        await tx.stockCount.updateMany({
            where: { id: countId, businessProfileId, status: { not: 'RECONCILED' } },
            data: { updatedAt: new Date() },
        });
        if (counted === null) {
            return tx.stockCountItem.update({ where: { id: itemId }, data: { countedQty: null, discrepancy: null, notes } });
        }

        const against = seen ?? item.systemQty;
        const product = (await stockMovements.lockProducts(tx, businessProfileId, [item.productId])).get(item.productId);
        const state = lineState({ systemQty: against }, product);
        if (state === 'MISSING') throw refusal(409, 'This product is no longer in your shop. Take it out of the count.', 'STOCK_COUNT_PRODUCT_MISSING');
        if (state === 'NOT_TRACKED') throw refusal(409, 'The stock of this product is no longer tracked. Take it out of the count.', 'STOCK_COUNT_NOT_TRACKED');
        refuseOneFigure(product);
        if (state === 'CHANGED') {
            throw refusal(409, `Stock moved while this product was being counted: the system had ${against} and now has ${product.stockQty}. Count it again.`, 'STOCK_COUNT_CHANGED');
        }

        const saved = await tx.stockCountItem.update({
            where: { id: itemId },
            data: { systemQty: against, countedQty: counted, discrepancy: counted - against, notes },
        });
        if (against !== item.systemQty) {
            await stockMovements.recordStockChange(tx, 'RECOUNT', {
                businessProfileId, actor, targetId: countId, ipAddress,
                metadata: {
                    itemId, productId: item.productId, name: product.name,
                    systemQty: { before: item.systemQty, after: against }, countedQty: { before: item.countedQty, after: counted },
                },
            });
        }
        return saved;
    });
}

/** Writes every counted figure to the products and closes the count: all of them, once, or none. */
async function reconcileStockCount(prisma, { businessProfileId, countId, expectedLines, actor, context, ipAddress }) {
    await prisma.$transaction(async (tx) => {
        // A second reconcile waits here, then finds the count closed.
        const count = await lockCount(tx, businessProfileId, countId);
        if (!count) throw refusal(404, 'Stock count not found.');
        if (count.status === 'RECONCILED') throw refusal(400, 'Already reconciled.');

        const items = (await tx.stockCountItem.findMany({ where: { stockCountId: countId } })).filter(isCounted);
        // Legacy callers omit the review. An explicit empty review means
        // no line was counted, so it must not apply a concurrent addition.
        if (expectedLines !== undefined) {
            if (!Array.isArray(expectedLines) || expectedLines.length !== items.length) throw reviewChanged();
            const remaining = new Map(items.map((item) => [item.id, item]));
            for (const line of expectedLines) {
                const saved = remaining.get(line?.id);
                if (!saved || saved.systemQty !== line.systemQty || saved.countedQty !== line.countedQty) throw reviewChanged();
                remaining.delete(line.id);
            }
        }
        await lockWorkAuthority(tx, { actor, context, businessProfileId, locationId: null, right: 'retail.manage', method: 'POST' });
        const held = await stockMovements.lockProducts(tx, businessProfileId, items.map((i) => i.productId));
        held.forEach(refuseOneFigure);
        stockMovements.assertCurrentCount(items, held);
        // r36/P1: ALL-OR-NOTHING. Every counted line must resolve to exactly
        // one of this business's products, or the whole transaction rolls
        // back: the count stays open and no stock moves.
        for (const item of items) {
            const applied = await tx.businessProduct.updateMany({
                where: { id: item.productId, businessProfileId, stockQty: item.systemQty },
                data: { stockQty: item.countedQty },
            });
            if (applied.count !== 1) {
                throw refusal(400, `Product ${item.productId} no longer belongs to this business — reconciliation aborted with no stock changes applied.`, 'PRODUCT_MISSING');
            }
        }
        const claimed = await tx.stockCount.updateMany({
            where: { id: countId, businessProfileId, status: { not: 'RECONCILED' } },
            data: { status: 'RECONCILED', reconciledAt: new Date() },
        });
        if (claimed.count !== 1) throw refusal(400, 'Already reconciled.');
        await stockMovements.recordStockChange(tx, 'COUNT', {
            businessProfileId, actor, targetId: countId, ipAddress,
            metadata: { lines: items.map((item) => {
                const product = held.get(item.productId);
                return { itemId: item.id, productId: item.productId, name: product.name, before: product.stockQty, after: item.countedQty };
            }) },
        });
    });
    return prisma.stockCount.findFirst({ where: { id: countId, businessProfileId }, include: { items: true } });
}

// A direct correction on a product is separate from a multi-line count.
function checkCorrection(body, before) {
    // Older clients do not send a snapshot. Explicit null means untracked.
    if (!Object.prototype.hasOwnProperty.call(body, 'expectedStockQty')) return;
    if (body.expectedStockQty !== before) {
        throw refusal(409, 'Stock changed. Reopen the product and count it again.', 'STOCK_COUNT_CHANGED');
    }
}

module.exports = { checkCorrection, lineState, listStockCounts, recordCountLine, reconcileStockCount };
