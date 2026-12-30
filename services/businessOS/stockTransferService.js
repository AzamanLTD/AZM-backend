'use strict';

const { Prisma } = require('@prisma/client');
const { employeeRights } = require('../access/effectiveRights');
const { scopeOf } = require('../access/outletScope');
const { sizesOf, sizeList, total, changeSize } = require('../sizeStock');
const { MAX_STOCK_QTY } = require('../productStockDisplay');
const { recordStockChange } = require('./stockMovementService');

const units = require('./transferUnits');

const MANAGE = 'retail.manage';
const refuse = (statusCode, code, message) => {
    throw Object.assign(new Error(message), { statusCode, code });
};
const forbidden = () => refuse(403, 'OUTLET_FORBIDDEN', 'Manage stock at both branches to transfer it.');
const missing = () => refuse(404, 'TRANSFER_NOT_FOUND', 'This transfer is not available.');
const mismatch = () => refuse(409, 'TRANSFER_ITEM_CHANGED', 'Check the branches, SKUs, barcode and size again.');
const text = (s, limit = 200) => typeof s === 'string' && s.length > 0 && s.length <= limit && s.trim() === s && !s.includes('\0');
const count = n => Number.isInteger(n) && n > 0 && n <= MAX_STOCK_QTY;
const remaining = t => t.quantity - t.receivedQty - t.returnedQty;

// Middleware checks one assigned grant before entering the route. This does
// not select the transfer's branch. Both grants are checked again below.
const entryOutlet = (_req, scope) => scope.outletsFor(MANAGE)?.[0] ?? null;

async function branches(tx, { businessProfileId: bp, actor }, write) {
    const lock = write ? Prisma.sql`FOR SHARE` : Prisma.empty;
    const [shop] = await tx.$queryRaw`
        SELECT "userId" FROM "BusinessProfile"
        WHERE id = ${bp} AND category = 'RETAIL' AND NOT "isSuspended" ${lock}`;
    if (!shop) forbidden();

    let scope = scopeOf(null);
    if (shop.userId !== actor.id) {
        // Only an active employee can move goods for the owner. Lock the
        // employee and their grants before resolving effective permissions.
        // A new assignment needs a key-share lock on the same employee.
        const [person] = await tx.$queryRaw`
            SELECT id FROM "BusinessEmployee" WHERE "businessProfileId" = ${bp}
            AND "userId" = ${actor.id} AND status = 'ACTIVE' ${write ? Prisma.sql`FOR UPDATE` : Prisma.empty}`;
        if (!person) forbidden();
        if (write) {
            await tx.$queryRaw`
                SELECT a.id FROM "EmployeeRoleAssignment" a JOIN "BusinessRole" r ON r.id = a."roleId"
                WHERE a."employeeId" = ${person.id} ORDER BY r.id, a.id FOR SHARE OF a, r`;
        }
        const employee = await tx.businessEmployee.findUnique({
            where: { id: person.id },
            select: { role: true, businessProfileId: true, permissions: true, roleAssignments: { include: { role: true } } },
        });
        const rights = employeeRights(employee);
        if (employee.roleAssignments.length && rights.source !== 'assignments') forbidden();
        scope = scopeOf(rights);
    }
    const locations = await tx.$queryRaw`
        SELECT id, label FROM "BusinessLocation"
        WHERE "businessProfileId" = ${bp} AND "isActive" ORDER BY id ${lock}`;
    const allowed = new Map(locations.filter(l => scope.can(MANAGE, l.id)).map(l => [l.id, l.label]));
    if (allowed.size < 2 && !scope.can(MANAGE, null)) forbidden();
    return allowed;
}

function both(labels, t) {
    if (!labels.has(t.fromLocationId) || !labels.has(t.toLocationId)) forbidden();
}

function view(t, labels, required = false) {
    both(labels, t);
    return {
        ...(required ? { serialsRequired: true } : {}),
        id: t.id, productName: t.productName, barcode: t.barcode, sizeGroup: t.sizeGroup, size: t.size,
        fromLocationId: t.fromLocationId, fromLabel: labels.get(t.fromLocationId), fromProductId: t.fromProductId, fromSku: t.fromSku,
        toLocationId: t.toLocationId, toLabel: labels.get(t.toLocationId), toProductId: t.toProductId, toSku: t.toSku,
        quantity: t.quantity, receivedQty: t.receivedQty, returnedQty: t.returnedQty, remainingQty: remaining(t),
        createdAt: t.createdAt, updatedAt: t.updatedAt,
    };
}

const selectProduct = {
    id: true, name: true, locationId: true, sku: true, barcode: true, stockQty: true, sizeStock: true, variants: true,
};

function eligible(p) {
    if (!text(p.sku, 50) || !text(p.barcode, 100) || !p.locationId || !(p.stockQty === 0 || count(p.stockQty))) return false;
    if (p.sizeStock == null) return true;
    const sizes = sizesOf(p);
    return !!sizes && text(sizes.group) && !!sizes.left && Object.keys(sizes.left).length > 0 &&
        Object.entries(sizes.left).every(([key, n]) => text(key) && (n === 0 || count(n))) && total(sizes) === p.stockQty;
}

async function list(prisma, context) {
    const { businessProfileId } = context;
    return prisma.$transaction(async tx => {
        const labels = await branches(tx, context, false);
        const ids = [...labels.keys()];
        if (ids.length < 2) return { businessProfileId, products: [], transfers: [] };
        const products = await tx.businessProduct.findMany({
            where: {
                businessProfileId, locationId: { in: ids }, isActive: true, stockQty: { not: null },
                sku: { not: null }, barcode: { not: null }, OR: [{ category: null }, { category: 'RETAIL' }],
            },
            select: selectProduct, orderBy: [{ name: 'asc' }, { id: 'asc' }],
        });
        // A busy shop's recent history must never displace an open delivery.
        const rows = await tx.$queryRaw`
            WITH permitted AS (
                SELECT * FROM "StockTransfer" WHERE "businessProfileId" = ${businessProfileId}
                AND "fromLocationId" IN (${Prisma.join(ids)}) AND "toLocationId" IN (${Prisma.join(ids)})
            )
            (SELECT * FROM permitted WHERE quantity > "receivedQty" + "returnedQty" ORDER BY "updatedAt" DESC, id)
            UNION ALL
            (SELECT * FROM permitted WHERE quantity = "receivedQty" + "returnedQty" ORDER BY "updatedAt" DESC, id LIMIT 30)`;
        const ready = await units.enabled(tx);
        const tracked = ready ? await units.tracked(tx, businessProfileId, rows.map(t => t.id)) : new Set();
        return {
            businessProfileId,
            ...(ready && !context.impersonating ? { serialsAllowed: true } : {}),
            products: products.filter(eligible).map(p => ({
                id: p.id, name: p.name, sku: p.sku, barcode: p.barcode, stockQty: p.stockQty,
                locationId: p.locationId, locationLabel: labels.get(p.locationId),
                sizeGroup: sizesOf(p)?.group ?? null, sizes: sizeList(p),
            })),
            transfers: rows.map(t => view(t, labels, tracked.has(t.id))),
        };
    }, { isolationLevel: 'RepeatableRead' });
}

function read(body, transferId) {
    const { requestId, quantity } = body ?? {};
    if (!text(requestId, 100) || !/^[A-Za-z0-9_-]{8,100}$/.test(requestId) || !count(quantity)) {
        refuse(400, 'INVALID_TRANSFER', 'Choose whole units and a unique transfer reference.');
    }
    if (transferId !== undefined) {
        const { kind, expectedRemaining } = body;
        if (!text(transferId) || !['RECEIVE', 'RETURN'].includes(kind) || !count(expectedRemaining) || quantity > expectedRemaining) {
            refuse(400, 'INVALID_TRANSFER_ACTION', 'Check how many units were physically received and where.');
        }
        return { requestId, quantity, kind, expectedRemaining, transferId };
    }
    const { fromProductId, toProductId, fromLocationId, toLocationId, fromSku, toSku, barcode, size = null, sizeGroup = null } = body;
    if (![fromProductId, toProductId, fromLocationId, toLocationId].every(s => text(s))
        || fromProductId === toProductId || fromLocationId === toLocationId || fromSku === toSku
        || !text(fromSku, 50) || !text(toSku, 50) || !text(barcode, 100)
        || ((size !== null || sizeGroup !== null) && (!text(size) || !text(sizeGroup)))) {
        refuse(400, 'INVALID_TRANSFER_ITEM', 'Select the same item at two different branches.');
    }
    const pair = { fromProductId, toProductId, fromLocationId, toLocationId, fromSku, toSku, barcode, size, sizeGroup };
    return { requestId, quantity, kind: 'DISPATCH', expectedRemaining: null, pair };
}

async function lockedProduct(tx, businessProfileId, pair, kind) {
    // Lock opposite directions in the same order. After dispatch we need the
    // actual receiving shelf only. A changed destination must not prevent a
    // physical return to an unchanged origin.
    const ids = kind === 'DISPATCH' ? [pair.fromProductId, pair.toProductId]
        : [kind === 'RECEIVE' ? pair.toProductId : pair.fromProductId];
    const rows = await tx.$queryRaw`
        SELECT id, name, "locationId", sku, barcode, "stockQty", "sizeStock" FROM "BusinessProduct"
        WHERE "businessProfileId" = ${businessProfileId} AND id IN (${Prisma.join(ids)})
        AND "isActive" AND (category IS NULL OR category = 'RETAIL') ORDER BY id FOR UPDATE`;
    if (rows.length !== ids.length) mismatch();
    for (const row of rows) {
        const from = row.id === pair.fromProductId;
        const sizes = sizesOf(row);
        if (!eligible(row) || row.barcode !== pair.barcode || row.sku !== (from ? pair.fromSku : pair.toSku)
            || row.locationId !== (from ? pair.fromLocationId : pair.toLocationId)
            || (sizes?.group ?? null) !== pair.sizeGroup
            || (sizes && !Object.hasOwn(sizes.left, pair.size))) mismatch();
    }
    if (rows.length === 2 && pair.sizeGroup) {
        const keys = p => Object.keys(sizesOf(p).left).sort();
        if (JSON.stringify(keys(rows[0])) !== JSON.stringify(keys(rows[1]))) mismatch();
    }
    return rows.find(p => p.id === ids[0]);
}

async function applyStock(tx, product, transfer, input, context) {
    const { businessProfileId, actor, ipAddress } = context;
    const { kind, quantity, requestId, expectedRemaining } = input;
    const units = kind === 'DISPATCH' ? -quantity : quantity;
    // stockQty and the size balances already exclude held app orders.
    const beforeQty = product.stockQty;
    const afterQty = beforeQty + units;
    if (afterQty > MAX_STOCK_QTY) refuse(409, 'STOCK_LIMIT', 'This receipt would exceed the stock limit.');
    if (afterQty < 0 || (transfer.size && !await changeSize(tx, { productId: product.id, size: transfer.size, units }))) {
        refuse(409, 'INSUFFICIENT_STOCK', 'There are not enough available units at this branch.');
    }
    if (!transfer.size) {
        await tx.businessProduct.update({ where: { id: product.id }, data: { stockQty: afterQty } });
    }
    await tx.stockTransferAction.create({ data: {
        businessProfileId, transferId: transfer.id, actorId: actor.id,
        requestId, kind, quantity, expectedRemaining, beforeQty, afterQty,
    } });
    await recordStockChange(tx, 'ADJUST', {
        businessProfileId, actor, targetId: businessProfileId, ipAddress,
        metadata: {
            productId: product.id, name: product.name, before: beforeQty, after: afterQty,
            transferId: transfer.id, transferKind: kind, size: transfer.size,
            fromLocationId: transfer.fromLocationId, toLocationId: transfer.toLocationId,
            orderRef: 'Transfer ' + transfer.id,
        },
    });
}

async function write(prisma, context, body, transferId) {
    const { businessProfileId, actor } = context;
    const input = read(body, transferId);
    const serials = units.keys(body);
    if (serials.length && context.impersonating) forbidden();
    const { requestId, quantity, kind, pair, expectedRemaining } = input;
    return prisma.$transaction(async tx => {
        // Serialize even the first use, when there is no action row to lock.
        const key = 'stock-transfer:' + businessProfileId + ':' + requestId;
        await tx.$queryRaw`SELECT 1 AS held FROM pg_advisory_xact_lock(hashtext(${key}))`;
        const labels = await branches(tx, context, true);
        const ready = await units.enabled(tx);
        if (serials.length && !ready) {
            refuse(503, 'SERIALS_UNAVAILABLE', 'Serial tracking is unavailable. No stock moved.');
        }
        const result = (transfer, replayed) => ({
            businessProfileId, requestId, replayed, transfer: view(transfer, labels, serials.length > 0),
        });
        const old = await tx.stockTransferAction.findFirst({
            where: { businessProfileId, requestId }, include: { transfer: true },
        });
        if (old) {
            if (old.actorId !== actor.id || old.kind !== kind || old.quantity !== quantity || old.expectedRemaining !== expectedRemaining
                || old.transfer.businessProfileId !== businessProfileId
                || (ready && !(await units.matches(tx, businessProfileId, requestId, serials)))
                || (pair ? Object.keys(pair).some(k => old.transfer[k] !== pair[k]) : old.transferId !== transferId)) {
                refuse(409, 'TRANSFER_REF_USED', 'That reference already belongs to a different stock change.');
            }
            return result(old.transfer, true);
        }
        let transfer;
        let product;
        if (pair) {
            both(labels, pair);
            product = await lockedProduct(tx, businessProfileId, pair, kind);
            transfer = await tx.stockTransfer.create({ data: {
                businessProfileId, ...pair, productName: product.name, quantity, createdById: actor.id,
            } });
        } else {
            const [pending] = await tx.$queryRaw`
                SELECT * FROM "StockTransfer" WHERE "businessProfileId" = ${businessProfileId} AND id = ${transferId} FOR UPDATE`;
            if (!pending) missing();
            both(labels, pending);
            if (remaining(pending) !== expectedRemaining) {
                refuse(409, 'TRANSFER_CHANGED', 'Someone has already recorded units. Refresh and check the delivery.');
            }
            product = await lockedProduct(tx, businessProfileId, pending, kind);
            const field = kind === 'RECEIVE' ? 'receivedQty' : 'returnedQty';
            transfer = await tx.stockTransfer.update({ where: { id: transferId }, data: { [field]: { increment: quantity } } });
        }
        await applyStock(tx, product, transfer, input, context);
        if (ready) await units.record(tx, businessProfileId, transfer, input, serials);
        return result(transfer, false);
    });
}

module.exports = { entryOutlet, list, write };
