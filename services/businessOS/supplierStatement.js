'use strict';

// This records invoices and money already paid. It does not transfer funds,
// infer debt from purchases, or post a second expense to the business ledger.
const { Prisma } = require('@prisma/client');
const { requestedBusinessIdOf } = require('../businessSelection');

function refuse(statusCode, code, message) {
    throw Object.assign(new Error(message), { statusCode, code });
}

function context(req) {
    const businessProfileId = requestedBusinessIdOf(req);
    if (!businessProfileId || req.adminBusinessScope || req.businessProfileId !== businessProfileId || !req.user?.id) {
        refuse(403, 'SUPPLIER_ACCESS', 'Select a shop where you can manage suppliers.');
    }
    return { businessProfileId, supplierId: req.params.id, createdById: req.user.id };
}

function input(body = {}) {
    const { kind, amountGhs, reference, requestId, expectedOutstandingGhs } = body || {};
    if (!['INVOICE', 'PAYMENT'].includes(kind) ||
        typeof amountGhs !== 'string' || !/^(0|[1-9]\d{0,9})(\.\d{1,2})?$/.test(amountGhs) ||
        new Prisma.Decimal(amountGhs).lte(0) ||
        typeof expectedOutstandingGhs !== 'string' || !/^(0|[1-9]\d{0,23})(\.\d{1,2})?$/.test(expectedOutstandingGhs) ||
        typeof reference !== 'string' || !reference.trim() || reference.trim().length > 80 || /[\x00-\x1f\x7f]/.test(reference) ||
        typeof requestId !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(requestId)) {
        refuse(400, 'INVALID_STATEMENT_ENTRY', 'Check the type, reference and amount in cedis.');
    }
    return { kind, reference: reference.trim(), referenceKey: reference.trim().replace(/\s+/g, ' ').toLowerCase(), amountGhs, requestId };
}

async function lock(tx, { supplierId, businessProfileId }) {
    const rows = await tx.$queryRaw`SELECT id FROM "Supplier"
        WHERE id = ${supplierId} AND "businessProfileId" = ${businessProfileId} FOR UPDATE`;
    if (!rows.length) refuse(404, 'SUPPLIER_NOT_FOUND', 'This supplier is not here any more.');
}

async function totals(tx, supplierId) {
    const groups = await tx.supplierStatementEntry.groupBy({
        by: ['kind'], where: { supplierId }, _sum: { amountGhs: true },
    });
    const sum = kind => groups.find(row => row.kind === kind)?._sum.amountGhs ?? new Prisma.Decimal(0);
    const billed = sum('INVOICE');
    const paid = sum('PAYMENT');
    return { billedGhs: billed.toFixed(2), paidGhs: paid.toFixed(2), outstandingGhs: billed.minus(paid).toFixed(2) };
}

function view(row) {
    const { id, supplierId, requestId, kind, reference, createdAt } = row;
    return { id, supplierId, requestId, kind, reference, createdAt, amountGhs: row.amountGhs.toFixed(2) };
}

const PAGE = 50;

// Entries are append-only. Resolve the last returned entry inside the selected
// supplier so the client never supplies the sort time or another shop's anchor.
async function olderThan(tx, supplierId, cursor) {
    if (cursor === undefined) return {};
    const invalid = () => refuse(400, 'INVALID_STATEMENT_CURSOR', 'Refresh the statement before loading older entries.');
    if (typeof cursor !== 'string' || cursor.length !== 36 ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(cursor)) invalid();
    const entry = await tx.supplierStatementEntry.findFirst({
        where: { supplierId, id: cursor }, select: { createdAt: true, id: true },
    });
    if (!entry) invalid();
    return { OR: [
        { createdAt: { lt: entry.createdAt } },
        { createdAt: entry.createdAt, id: { lt: entry.id } },
    ] };
}

function read(db, req) {
    const scope = context(req);
    const { supplierId } = scope;
    return db.$transaction(async tx => {
        await lock(tx, scope);
        const boundary = await olderThan(tx, supplierId, req.query?.cursor);
        const rows = await tx.supplierStatementEntry.findMany({
            where: { supplierId, ...boundary }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: PAGE + 1,
        });
        const entries = rows.slice(0, PAGE).map(view);
        const hasMore = rows.length > PAGE;
        // Writes take the same supplier lock. The balance is current for the
        // whole statement even when reading older pages after a new payment.
        return { supplierId, ...await totals(tx, supplierId), entries, hasMore,
            nextCursor: hasMore ? entries[PAGE - 1].id : null };
    });
}

function record(db, req) {
    const scope = context(req);
    const { supplierId, createdById } = scope;
    const data = input(req.body);
    return db.$transaction(async tx => {
        await lock(tx, scope);
        const ledger = tx.supplierStatementEntry;
        const prior = await ledger.findFirst({ where: { supplierId, requestId: data.requestId } });
        if (prior) {
            if (prior.createdById === createdById && prior.kind === data.kind && prior.reference === data.reference &&
                prior.amountGhs.eq(data.amountGhs)) return view(prior);
            refuse(409, 'REQUEST_CONFLICT', 'This request was used for a different entry.');
        }
        const duplicate = await ledger.findFirst({ where: { supplierId, kind: data.kind, referenceKey: data.referenceKey } });
        if (duplicate) refuse(409, 'REFERENCE_USED', 'That reference is already on this statement.');
        const balance = new Prisma.Decimal((await totals(tx, supplierId)).outstandingGhs);
        if (!balance.eq(req.body.expectedOutstandingGhs)) {
            refuse(409, 'BALANCE_CHANGED', 'The balance changed. Review the latest statement first.');
        }
        if (data.kind === 'PAYMENT' && balance.lt(data.amountGhs)) {
            refuse(409, 'OVERPAYMENT', 'Record the invoice before paying more than the outstanding amount.');
        }
        return view(await ledger.create({ data: { ...data, supplierId, createdById, createdAt: new Date() } }));
    });
}

module.exports = { read, record };
