'use strict';

// =============================================================================
// The branch an online order is packed at, and collected from.
//
// With one branch, or when the things ordered are kept at one, there is nothing to
// ask. With several, the customer is asked at checkout (`locationId`;
// GET /storefront/:id/fulfilment-options says when, and lists them). An app that
// does not ask yet still sells: the order then has no branch, says `branchNeeded`,
// and somebody at the shop sets it.
// =============================================================================

const { ShopFulfilmentError } = require('./shopFulfilmentService');
const { BRANCH_SELECT } = require('./shopOrderWork');

const fail = (status, code, message) => { throw new ShopFulfilmentError(status, code, message); };

const openBranches = (prisma, businessProfileId) => prisma.businessLocation.findMany({
    where: { businessProfileId, isActive: true }, orderBy: [{ isPrimary: 'desc' }, { createdAt: 'asc' }, { id: 'asc' }], select: BRANCH_SELECT,
});

/** products: [{ name, locationId }]. The branch's id, or null when nobody said. */
async function branchForOrder(prisma, { businessProfileId, products, locationId }) {
    const branches = await openBranches(prisma, businessProfileId);
    const kept = products.filter((product) => product.locationId);
    if (locationId != null && locationId !== '') {
        const chosen = branches.find((branch) => branch.id === locationId);
        if (!chosen) fail(404, 'BRANCH_NOT_FOUND', 'Choose one of the shop\'s branches.');
        const elsewhere = kept.find((product) => product.locationId !== chosen.id);
        if (elsewhere) fail(409, 'NOT_AT_THIS_BRANCH', `${elsewhere.name} is not sold at ${chosen.label}. Choose another branch or take it out.`);
        return chosen.id;
    }
    if (branches.length === 1) return branches[0].id;
    const own = [...new Set(kept.map((product) => product.locationId))];
    return own.length === 1 && branches.some((branch) => branch.id === own[0]) ? own[0] : null;
}

/** What checkout shows: the branches, and whether the customer has to choose. */
async function branchChoice(prisma, businessProfileId) {
    const branches = await openBranches(prisma, businessProfileId);
    return { askBranch: branches.length > 1, branches: branches.map(({ id, label, address, phoneNumber }) => ({ id, label, address, phone: phoneNumber ?? null })) };
}

module.exports = { branchForOrder, branchChoice, openBranches };
