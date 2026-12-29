'use strict';

// =============================================================================
// A supplier's order arrives: its goods go on the shelf, once, with a line in the
// stock history, all in the caller's transaction.
//
// A product counted by size needs to be told which sizes came: `sizes` is
// { <line id>: { S: 3, M: 2 } }, adding up to the units that came. Without it
// nothing is received, because nobody could say later where the units went.
//
// A delivery is often short. `came` is { <line id>: n }, counted as the line was
// ordered (packs, or single units); a line it does not name came whole. What came
// is kept on every line as `receivedQty`, the order is closed either way, and only
// what came goes on the shelf.
// =============================================================================

const stockMovements = require('./stockMovementService');
const { unitsOf } = require('../retailCostService');
const { sizesOf, sizeList, changeSize } = require('../sizeStock');

const refuse = (statusCode, code, message) => { throw Object.assign(new Error(message), { statusCode, code }); };

/** What came of each size of one line, as [[size, units]]. */
function sizesOfLine(product, units, sent) {
    const names = Object.keys(sizesOf(product).left);
    const came = Object.entries(sent && typeof sent === 'object' && !Array.isArray(sent) ? sent : {}).filter(([, n]) => n !== 0);
    if (came.some(([size, n]) => !names.includes(size) || !Number.isInteger(n) || n < 0) || came.reduce((sum, [, n]) => sum + n, 0) !== units) {
        refuse(409, 'SIZES_REQUIRED', `Say how many of each size of ${product.name} came: ${names.join(', ')}. Together ${units}.`);
    }
    return came;
}

/** How much of each line came, by line id, as it was ordered. */
function whatCame(items, sent) {
    const said = sent === undefined || sent === null ? {} : sent;
    if (typeof said !== 'object' || Array.isArray(said) || Object.keys(said).some((id) => !items.some((item) => item.id === id))) {
        refuse(400, 'INVALID_DELIVERY', 'Say how many came for each line of this order.');
    }
    const came = new Map(items.map((item) => {
        const n = said[item.id] === undefined ? item.quantity : said[item.id];
        if (!Number.isInteger(n) || n < 0 || n > item.quantity) {
            refuse(400, 'INVALID_DELIVERY', `Of ${item.productName}, ${item.quantity} were ordered. Say how many of them came.`);
        }
        return [item.id, n];
    }));
    if (![...came.values()].some((n) => n > 0)) refuse(400, 'NOTHING_CAME', 'Nothing came. Cancel the order instead.');
    return came;
}

async function receivePurchaseOrder(tx, { businessProfileId, id, data, sizes = {}, came: said, actor, ipAddress }) {
    // CAS: only the first receiver flips an open PO to RECEIVED. Open
    // only, so a receive can never overtake a cancellation that landed
    // after the caller's own check.
    const claimed = await tx.purchaseOrder.updateMany({ where: { id, businessProfileId, status: { in: ['DRAFT', 'SUBMITTED'] } }, data });
    if (claimed.count !== 1) {
        const now = await tx.purchaseOrder.findFirst({ where: { id, businessProfileId }, select: { status: true } });
        throw new Error(now?.status === 'CANCELLED'
            ? 'Purchase order was cancelled. No stock was added.'
            : 'Purchase order already received.');
    }
    const items = await tx.purchaseOrderItem.findMany({ where: { purchaseOrderId: id } });
    const cameOf = whatCame(items, said);
    const held = await stockMovements.lockProducts(tx, businessProfileId, items.map((i) => i.productId));
    const received = [];
    const didNotCome = items.filter((item) => cameOf.get(item.id) === 0).map((item) => item.id);
    for (const item of items) {
        const quantity = cameOf.get(item.id);
        await tx.purchaseOrderItem.update({ where: { id: item.id }, data: { receivedQty: quantity } });
        const product = item.productId ? held.get(item.productId) : null;
        if (!product || quantity === 0) continue;
        // A line ordered in packs adds packs x units per pack.
        const units = unitsOf({ ...item, quantity });
        const came = sizesOf(product) ? sizesOfLine(product, units, sizes?.[item.id]) : null;
        if (came) {
            for (const [size, n] of came) await changeSize(tx, { productId: product.id, size, units: n });
        } else {
            // Increment atomically, scoped to the effective business. A
            // product nobody counts (stockQty NULL) stays uncounted.
            await tx.businessProduct.updateMany({ where: { id: item.productId, businessProfileId }, data: { stockQty: { increment: units } } });
        }
        const before = product.stockQty;
        product.stockQty = before === null ? null : before + units;
        // `quantity` is always units here; packs say how they came.
        received.push({
            itemId: item.id, productId: item.productId, quantity: units,
            ...(item.unitsPerPack ? { packs: quantity, unitsPerPack: item.unitsPerPack } : {}),
            ...(quantity < item.quantity ? { ordered: item.quantity } : {}),
            ...(came ? { sizes: Object.fromEntries(came) } : {}),
            before, after: product.stockQty,
        });
    }
    await stockMovements.recordStockChange(tx, 'RECEIPT', { businessProfileId, actor, targetId: id, ipAddress, metadata: { lines: received, ...(didNotCome.length ? { didNotCome } : {}) } });
}

/**
 * The latest orders. A line of one still on its way also has the product's
 * picture and, for a product counted by size, the sizes to choose from.
 */
async function listPurchaseOrders(prisma, businessProfileId) {
    const orders = await prisma.purchaseOrder.findMany({
        where: { businessProfileId }, include: { supplier: true, items: true }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 100,
    });
    const open = (order) => order.status === 'DRAFT' || order.status === 'SUBMITTED';
    const ids = [...new Set(orders.filter(open).flatMap((o) => o.items.map((i) => i.productId)).filter(Boolean))];
    if (ids.length === 0) return orders;
    const products = new Map((await prisma.businessProduct.findMany({
        where: { businessProfileId, id: { in: ids } }, select: { id: true, imageUrls: true, stockQty: true, sizeStock: true, variants: true },
    })).map((p) => [p.id, p]));
    return orders.map((order) => (!open(order) ? order : {
        ...order,
        items: order.items.map((item) => {
            const product = products.get(item.productId);
            return { ...item, photoUrl: stockMovements.photoOf(product), sizes: sizeList(product)?.map((s) => s.name) ?? null };
        }),
    }));
}

// The 100 most recent orders are a display limit. Older open deliveries
// still contribute to replenishment, including partially received packs.
async function purchaseLedger(prisma, businessProfileId) {
    const purchaseOrders = await listPurchaseOrders(prisma, businessProfileId);
    if (purchaseOrders.length < 100) return { purchaseOrders };
    const totals = await prisma.$queryRaw`
        SELECT i."productId", SUM((i.quantity::numeric - i."receivedQty") * COALESCE(i."unitsPerPack", 1)) AS units,
            COALESCE(SUM((i.quantity::numeric - i."receivedQty") * COALESCE(i."unitsPerPack", 1))
                FILTER (WHERE o.status = 'SUBMITTED'), 0) AS submitted,
            BOOL_AND(i.quantity > 0 AND i."receivedQty" BETWEEN 0 AND i.quantity AND COALESCE(i."unitsPerPack", 1) > 0) AS valid
        FROM "PurchaseOrderItem" i JOIN "PurchaseOrder" o ON o.id = i."purchaseOrderId"
        WHERE o."businessProfileId" = ${businessProfileId} AND o.status IN ('DRAFT', 'SUBMITTED')
            AND i."productId" IS NOT NULL
        GROUP BY i."productId"`;
    if (totals.some(t => !t.valid || !Number.isSafeInteger(Number(t.units)))) return { purchaseOrders };
    // Older clients include drafts. Confirmed arrivals use the same keys,
    // including an explicit zero when a product appears only on drafts.
    return {
        purchaseOrders,
        incomingUnits: Object.fromEntries(totals.map(t => [t.productId, Number(t.units)])),
        submittedUnits: Object.fromEntries(totals.map(t => [t.productId, Number(t.submitted)])),
    };
}

module.exports = { receivePurchaseOrder, listPurchaseOrders, purchaseLedger };
