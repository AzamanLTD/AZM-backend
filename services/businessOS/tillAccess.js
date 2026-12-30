'use strict';

const { resolveOutletScope } = require('../access/outletScope');
const { lockWorkAuthority } = require('../access/lockWorkAuthority');
const { PosOrderError } = require('./posOrderService');

const valid = value => typeof value === 'string' && value.length > 0 &&
    value.length <= 64 && value.trim() === value && !value.includes('\0');
const strict = outlet => ({ outlet, useAssignedRights: true, strictAssignments: true });
const entry = key => strict((_req, scope) => {
    const outlets = scope.outletsFor(key);
    // No grant must produce a permission refusal, not a request to pick
    // another outlet on an endpoint which does not take a selection.
    return outlets === null ? null : outlets[0] ?? scope.outletIds?.[0] ?? null;
});

// The first permitted outlet is enough to enter the picker or request an
// undo. It never determines where a sale is made or returned.
const settlement = entry('orders.manage');
const refund = entry('orders.refund');

function atTill(pick) {
    return strict((req, scope) => {
        if (scope.can('orders.manage', null)) return null;
        const id = pick(req);
        return valid(id) ? id : null;
    });
}
const sale = atTill(req => req.body?.locationId);
const products = atTill(req => req.query.branchId);

// A cashier cannot change the outlet of an existing live basket by
// supplying a new location on its update. The same applies to receipt links.
const basket = strict(async (req, scope) => {
    if (scope.can('orders.manage', null)) return null;
    const row = await req.app.get('prisma').tillBasket.findFirst({
        where: { id: req.params.basketId, businessProfileId: req.businessProfileId, cashierId: req.user.id },
        select: { locationId: true },
    });
    return row?.locationId;
});
const receipt = strict(async (req, scope) => {
    if (scope.can('orders.view', null) || scope.can('orders.manage', null)) return null;
    const row = await req.app.get('prisma').businessOrder.findFirst({
        where: { id: req.params.orderId, businessProfileId: req.businessProfileId },
        select: { locationId: true },
    });
    return row?.locationId;
});

function branchId(value) {
    if (value == null || value === '') return null;
    if (!valid(value)) throw new PosOrderError('Choose a valid branch.', 'INVALID_BRANCH', 400);
    return value;
}

const forbidden = () => {
    throw new PosOrderError('This till is not available to you at that branch.', 'OUTLET_FORBIDDEN', 403);
};

async function listBranches(req, db, businessProfileId) {
    const rows = await db.businessLocation.findMany({
        where: { businessProfileId, isActive: true }, select: { id: true, label: true },
        orderBy: [{ label: 'asc' }, { id: 'asc' }],
    });
    return {
        branches: rows.filter(row => !req.access || req.access.can('orders.manage', row.id)),
        branchRequired: Boolean(req.access && !req.access.can('orders.manage', null)),
    };
}

// Navigation only. An outlet grant must never elevate the caller to
// business-wide order management in either staff profile.
async function canUseTill(db, userId, businessProfileId) {
    const scope = await resolveOutletScope(db, { userId, businessProfileId, strictAssignments: true });
    const ids = scope.outletsFor('orders.manage');
    if (ids === null) return true;
    return ids.length > 0 && Boolean(await db.businessLocation.findFirst({
        where: { id: { in: ids }, businessProfileId, isActive: true }, select: { id: true },
    }));
}

// Recheck current grants inside the transaction and on a recovered sale.
// An undo checks the stored location, never the selected till or a body hint.
function guard(req, key) {
    const context = req.businessContext;
    if (!context) return undefined;
    const { businessProfileId } = req;
    const userId = req.user.id;
    return async (tx, locationId, writing = false) => {
        if (!context.isAdminImpersonation && !req.access?.can(key, locationId ?? null)) forbidden();
        if (writing) {
            // Lock the same staff, assignments and role definitions used by
            // nearby receipts. A queued sale may outlive the cashier's shift.
            try {
                await lockWorkAuthority(tx, {
                    businessProfileId, locationId, actor: req.user, context, right: key, method: req.method,
                });
            } catch (err) {
                if (err.code === 'WORK_ACCESS_CHANGED') forbidden();
                throw err;
            }
            if (locationId && !context.isAdminImpersonation && !req.access.can(key, null)) {
                const [active] = await tx.$queryRaw`
                    SELECT id FROM "BusinessLocation"
                    WHERE id = ${locationId} AND "businessProfileId" = ${businessProfileId} AND "isActive" FOR SHARE`;
                if (!active) forbidden();
            }
            return;
        }
        if (context.isBusinessOwner || context.isAdminImpersonation) return;
        const scope = await resolveOutletScope(tx, { businessProfileId, userId, strictAssignments: true });
        if (!scope.can(key, locationId ?? null)) forbidden();
        if (!scope.can(key, null) && !await tx.businessLocation.findFirst({
            where: { id: locationId, businessProfileId, isActive: true }, select: { id: true },
        })) forbidden();
    };
}

module.exports = { settlement, refund, sale, products, basket, receipt, branchId, listBranches, guard, forbidden, canUseTill };
