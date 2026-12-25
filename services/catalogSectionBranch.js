// services/catalogSectionBranch.js
// =============================================================================
// Which branch a menu section belongs to: one of the business's own, or every
// branch (null).
//
// The dishes in it that belong to the branch it leaves go with it. A dish of a
// third branch would vanish from that branch's menu, so such a move is refused
// until the dish is moved or taken out of the section.
// =============================================================================
'use strict';

const fail = (httpStatus, code, message) => Object.assign(new Error(message), { httpStatus, code });

/** The branch as sent: null or '' for every branch, or an own one's id. */
async function ownBranch(prisma, businessProfileId, locationId) {
    if (locationId === null || locationId === undefined || locationId === '') return null;
    const branch = typeof locationId === 'string'
        && await prisma.businessLocation.findFirst({ where: { id: locationId, businessProfileId }, select: { id: true } });
    if (!branch) throw fail(404, 'BRANCH_NOT_FOUND', 'Branch not found.');
    return branch.id;
}

/** Write the section's new branch together with its other changes. */
async function moveSection(prisma, { section, locationId, data }) {
    return prisma.$transaction(async (tx) => {
        if (locationId && locationId !== section.locationId) {
            if (section.locationId) {
                await tx.businessProduct.updateMany({
                    where: { catalogSectionId: section.id, locationId: section.locationId }, data: { locationId },
                });
            }
            const elsewhere = await tx.businessProduct.count({
                where: { catalogSectionId: section.id, isActive: true, AND: [{ locationId: { not: null } }, { locationId: { not: locationId } }] },
            });
            if (elsewhere) {
                throw fail(409, 'DISHES_AT_ANOTHER_BRANCH', `${elsewhere === 1 ? 'One item' : `${elsewhere} items`} in this section belong to another branch. Move them first.`);
            }
        }
        return tx.catalogSection.update({ where: { id: section.id }, data: { ...data, locationId } });
    });
}

module.exports = { ownBranch, moveSection };
