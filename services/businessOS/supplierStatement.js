'use strict';

// This records invoices and money already paid. It does not transfer funds,
// infer debt from purchases, or post a second expense to the business ledger.
const { Prisma } = require('@prisma/client');
const { requestedBusinessIdOf } = require('../businessSelection');
const { normalizePermissions } = require('../../config/permissionTemplates');
const { employeeRights } = require('../access/effectiveRights');
const { scopeOf } = require('../access/outletScope');

function refuse(statusCode, code, message) {
    throw Object.assign(new Error(message), { statusCode, code });
}

const denied = () => refuse(403, 'SUPPLIER_ACCESS', 'Select a business where you can manage suppliers.');

function context(req) {
    const businessProfileId = requestedBusinessIdOf(req);
    if (!businessProfileId || req.adminBusinessScope || req.businessProfileId !== businessProfileId || !req.user?.id) denied();
    return { businessProfileId, supplierId: req.params.id, createdById: req.user.id };
}

const validTotal = value => typeof value === 'string' && /^(0|[1-9]\d{0,23})(\.\d{1,2})?$/.test(value);
// A full statement can exceed the default significant digits of Decimal.
const pesewas = value => {
    const [whole, part = ''] = value.split('.');
    return BigInt(whole + part.padEnd(2, '0'));
};

function input(body = {}) {
    const { kind, amountGhs, reference, requestId, expectedOutstandingGhs, expectedBilledGhs, expectedPaidGhs } = body || {};
    const reviewed = expectedBilledGhs !== undefined || expectedPaidGhs !== undefined;
    if (!['INVOICE', 'PAYMENT'].includes(kind) ||
        typeof amountGhs !== 'string' || !/^(0|[1-9]\d{0,9})(\.\d{1,2})?$/.test(amountGhs) ||
        new Prisma.Decimal(amountGhs).lte(0) ||
        !validTotal(expectedOutstandingGhs) ||
        (reviewed && (!validTotal(expectedBilledGhs) || !validTotal(expectedPaidGhs) ||
            pesewas(expectedBilledGhs) - pesewas(expectedPaidGhs) !== pesewas(expectedOutstandingGhs))) ||
        typeof reference !== 'string' || !reference.trim() || reference.trim().length > 80 || /[\x00-\x1f\x7f]/.test(reference) ||
        typeof requestId !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(requestId)) {
        refuse(400, 'INVALID_STATEMENT_ENTRY', 'Check the type, reference and amount in cedis.');
    }
    return { kind, reference: reference.trim(), referenceKey: reference.trim().replace(/\s+/g, ' ').toLowerCase(), amountGhs, requestId };
}

async function lock(tx, { supplierId, businessProfileId, createdById }) {
    const rows = await tx.$queryRaw`SELECT id FROM "Supplier"
        WHERE id = ${supplierId} AND "businessProfileId" = ${businessProfileId} FOR UPDATE`;
    if (!rows.length) refuse(404, 'SUPPLIER_NOT_FOUND', 'This supplier is not here any more.');

    // A request may have waited behind another statement update since the
    // route checked permission. Recheck before reading totals or replaying
    // a receipt. Hold the owner, employment and grant rows through commit.
    const [business] = await tx.$queryRaw`
        SELECT "userId" FROM "BusinessProfile" WHERE id = ${businessProfileId} AND NOT "isSuspended" FOR SHARE`;
    if (!business) denied();
    if (business.userId === createdById) return;

    const [employee] = await tx.$queryRaw`
        SELECT id, role, permissions FROM "BusinessEmployee"
        WHERE "businessProfileId" = ${businessProfileId} AND "userId" = ${createdById} AND status = 'ACTIVE' FOR UPDATE`;
    if (!employee) denied();
    const keys = normalizePermissions(employee.permissions);
    if (!keys.includes('*') && !keys.includes('retail.manage')) denied();

    // A supplier has no outlet. A grant for one branch cannot cover the
    // business-wide statement. Expired roles must not restore old rights.
    const held = await tx.$queryRaw`
        SELECT a.id FROM "EmployeeRoleAssignment" a JOIN "BusinessRole" r ON r.id = a."roleId"
        WHERE a."employeeId" = ${employee.id} ORDER BY r.id, a.id FOR SHARE OF a, r`;
    if (!held.length) return;
    const roleAssignments = await tx.employeeRoleAssignment.findMany({
        where: { employeeId: employee.id }, include: { role: true },
    });
    if (roleAssignments.some(a => a.businessProfileId !== businessProfileId ||
        (a.role.businessProfileId !== null && a.role.businessProfileId !== businessProfileId))) denied();
    const rights = employeeRights({ ...employee, businessProfileId, roleAssignments });
    if (rights.source !== 'assignments' || !scopeOf(rights).can('retail.manage', null)) denied();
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
    }, { isolationLevel: 'ReadCommitted' });
}

function record(db, req) {
    const scope = context(req);
    const { supplierId, createdById } = scope;
    const data = input(req.body);
    const { expectedOutstandingGhs, expectedBilledGhs, expectedPaidGhs } = req.body;
    return db.$transaction(async tx => {
        await lock(tx, scope);
        const ledger = tx.supplierStatementEntry;
        const prior = await ledger.findFirst({ where: { supplierId, requestId: data.requestId } });
        if (prior) {
            // Review preconditions apply to a new entry. A lost receipt
            // remains recoverable even after later invoices or payments.
            if (prior.createdById === createdById && prior.kind === data.kind && prior.reference === data.reference &&
                prior.amountGhs.eq(data.amountGhs)) return view(prior);
            refuse(409, 'REQUEST_CONFLICT', 'This request was used for a different entry.');
        }
        const duplicate = await ledger.findFirst({ where: { supplierId, kind: data.kind, referenceKey: data.referenceKey } });
        if (duplicate) refuse(409, 'REFERENCE_USED', 'That reference is already on this statement.');
        const current = await totals(tx, supplierId);
        const balance = new Prisma.Decimal(current.outstandingGhs);
        if (!balance.eq(expectedOutstandingGhs) || (expectedBilledGhs !== undefined &&
            (pesewas(current.billedGhs) !== pesewas(expectedBilledGhs) || pesewas(current.paidGhs) !== pesewas(expectedPaidGhs)))) {
            refuse(409, 'BALANCE_CHANGED', 'The statement changed. Review the latest entries first.');
        }
        if (data.kind === 'PAYMENT' && balance.lt(data.amountGhs)) {
            refuse(409, 'OVERPAYMENT', 'Record the invoice before paying more than the outstanding amount.');
        }
        return view(await ledger.create({ data: { ...data, supplierId, createdById, createdAt: new Date() } }));
    }, { isolationLevel: 'ReadCommitted' });
}

module.exports = { read, record };
