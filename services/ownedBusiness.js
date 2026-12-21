// services/ownedBusiness.js
// =============================================================================
// The business an owner acts for.
//
// A user may own several businesses (BusinessProfile.userId is not unique).
// The lookups "the caller's business" were findFirst({ where: { userId } })
// with no order, so PostgreSQL answered with whichever of the owner's rows it
// read first. An UPDATE writes a new version of a row, which can move it
// behind the others, so pausing a business, changing its portal look or
// overbooking setting, or editing its profile could make a different
// business answer the next request, mid-session.
//
// Every lookup of a business by its owner goes through findOwnedBusiness and
// gets the same one: the oldest (createdAt, then id). Choosing among several
// is not offered here; that is a product decision still to be made.
// =============================================================================

// A new array per call: Prisma is handed its own copy.
const ownedBusinessOrder = () => [{ createdAt: 'asc' }, { id: 'asc' }];

/**
 * The business `userId` owns, as prisma.businessProfile.findFirst would
 * answer with `args` (select / include / omit), or null. No user, no
 * business: an absent id never matches every row.
 */
async function findOwnedBusiness(prisma, userId, args = {}) {
    if (userId === undefined || userId === null) return null;
    return prisma.businessProfile.findFirst({
        ...args,
        where: { userId },
        orderBy: ownedBusinessOrder(),
    });
}

module.exports = { findOwnedBusiness, ownedBusinessOrder };
