'use strict';

// =============================================================================
// Azaman's own testing businesses.
//
// A business Azaman runs to try features (BusinessProfile.isTesting). What the
// mark means, and where each part is decided:
//
//   • Set and cleared only by an admin holding business.manage, with an audit
//     row in the same transaction (setTestingMark, below).
//   • Shown to customers with a "Testing" tag. Every read that names a
//     business also sends isTesting. It is listed after the real businesses,
//     without being verified, and is never sent as verified or featured
//     (withTestingTruth; services/marketplace/featuredBusiness).
//   • Moves no real money: middleware/testingBusinessMoney refuses every
//     request that would charge, pay out or settle.
//   • May ring up cash sales while the till is closed to everybody else
//     (services/businessOS/posOrderService), and run a room bill while those are
//     off (services/stayFolioService). What it writes down as paid is a record
//     marked as a test, and a business that has any stays a testing one.
//   • Left out of platform totals (REAL_BUSINESS, below).
//   • An admin holding business.manage may act in it as its owner would; any
//     other business is look-only (middleware/requirePermission
//     authorizeAdminImpersonation).
// =============================================================================

const { audit } = require('../utils/audit');

const TESTING_NO_MONEY = 'TESTING_BUSINESS_NO_MONEY';
const TESTING_NO_MONEY_MESSAGE = 'This is a testing business. No real money can be charged, paid out or settled here. Nothing was moved.';

/** Prisma filters for platform totals: the business itself, and rows of one. */
const REAL_BUSINESS = Object.freeze({ isTesting: false });
const OF_REAL_BUSINESS = Object.freeze({ businessProfile: { isTesting: false } });

class TestingBusinessError extends Error {
    constructor(message, status, code) {
        super(message);
        this.name = 'TestingBusinessError';
        this.status = status;
        this.statusCode = status;
        this.code = code;
    }
}

const isTesting = (business) => Boolean(business && business.isTesting === true);

/**
 * May this business work in the marketplace: a verified one, or one of
 * Azaman's own testing businesses. Suspension is a separate question.
 */
const isClearedToTrade = (business) => Boolean(business && (business.kybStatus === 'VERIFIED' || isTesting(business)));

/**
 * What the public sees of a row that carries the mark: a testing business
 * never reads as verified or featured, whatever is stored. Any other row (and
 * one read without the column) is returned as it is.
 */
function withTestingTruth(row) {
    if (!isTesting(row)) return row;
    return {
        ...row,
        ...('isVerified' in row ? { isVerified: false } : {}),
        ...('featured' in row ? { featured: false } : {}),
    };
}

/**
 * `{ isTesting: true }` for a testing business and nothing for any other: what
 * a view that names a business by its own fields spreads beside the name. A
 * client reads a missing field as "not testing", as from an older server.
 */
const testingTag = (business) => (isTesting(business) ? { isTesting: true } : {});

/**
 * Is this request an admin only looking at a business? True for an admin
 * scoped (middleware/adminBusinessScope) to any business but a testing one,
 * where the admin works as the owner. For the few pages that are private to
 * the people who work somewhere: team chat, repair receipts, the floor queue.
 */
const isAdminLookingIn = (req) => Boolean(req.adminBusinessScope && !isTesting(req.adminBusinessScope.business));

/** True when `businessProfileId` is a testing business. An unknown id is not. */
async function isTestingBusiness(prisma, businessProfileId) {
    if (!businessProfileId) return false;
    const row = await prisma.businessProfile.findUnique({
        where: { id: String(businessProfileId) },
        select: { isTesting: true },
    });
    return isTesting(row);
}

const MARK_SELECT = Object.freeze({
    id: true, bizId: true, businessName: true, category: true, isTesting: true,
    isVerified: true, kybStatus: true, isFeatured: true, featuredUntil: true, isSuspended: true,
});

// Money already held for a business's customers. It must be released or
// returned before the business can stop moving money.
const OPEN_ESCROW = ['FUNDED', 'IN_PROGRESS', 'PENDING_SETTLEMENT', 'DISPUTED', 'ADMIN_REVIEW'];

/** Anything written down as paid while the business was a testing one. */
async function hasTestSales(tx, businessProfileId) {
    const marked = { path: ['testing'], equals: true };
    const where = { businessProfileId, metadata: marked };
    return Boolean(await tx.businessLedgerEntry.findFirst({ where, select: { id: true } })
        || await tx.transitBooking.findFirst({ where, select: { id: true } })
        || await tx.outsidePayment.findFirst({ where: { business: businessProfileId, test: true }, select: { id: true } }));
}

/**
 * Set or clear the mark, with its audit row in the same transaction: if the
 * audit row cannot be written, nothing changes. Marking also takes the
 * business off the marketplace banner.
 */
async function setTestingMark(prisma, { bizId, testing, actor, ipAddress = null }) {
    if (typeof testing !== 'boolean') {
        throw new TestingBusinessError('Send { testing: true|false }.', 400, 'VALIDATION_ERROR');
    }
    return prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM "BusinessProfile" WHERE "bizId" = ${bizId} FOR UPDATE`;
        const before = await tx.businessProfile.findUnique({ where: { bizId }, select: MARK_SELECT });
        if (!before) throw new TestingBusinessError('Business not found.', 404, 'BUSINESS_NOT_FOUND');
        if (before.isTesting === testing) return before;

        if (testing) {
            if (before.isVerified || before.kybStatus === 'VERIFIED') {
                throw new TestingBusinessError('A verified business is a real one and cannot be marked as testing.', 409, 'BUSINESS_VERIFIED');
            }
            const held = await tx.smartEscrow.count({
                where: { status: { in: OPEN_ESCROW }, ticket: { businessProfileId: before.id } },
            });
            if (held > 0) {
                throw new TestingBusinessError('Customers\' money is still held for this business. Settle or return it before marking it as testing.', 409, 'BUSINESS_HOLDS_MONEY');
            }
        } else if (await hasTestSales(tx, before.id)) {
            // Its sales were tests. Without the mark they would read as real takings.
            throw new TestingBusinessError('This business has test sales in its books, so it stays a testing business. Register the real one on its own.', 409, 'BUSINESS_HAS_TEST_SALES');
        }

        const after = await tx.businessProfile.update({
            where: { id: before.id },
            data: { isTesting: testing, ...(testing ? { isFeatured: false, featuredUntil: null } : {}) },
            select: MARK_SELECT,
        });
        await audit(tx, {
            actorId: actor && actor.id,
            actorName: actor && actor.username,
            action: testing ? 'BUSINESS_TESTING_SET' : 'BUSINESS_TESTING_CLEARED',
            targetType: 'BUSINESS_PROFILE',
            targetId: before.id,
            metadata: { bizId: before.bizId, before: { isTesting: before.isTesting }, after: { isTesting: after.isTesting } },
            ipAddress,
        }, { throwOnError: true });
        return after;
    });
}

/**
 * Rename a testing business from the admin portal. Any other business is
 * renamed by its own people, in the business portal (services/businessService).
 */
async function renameTestingBusiness(prisma, { bizId, businessName, actor, ipAddress = null }) {
    const name = typeof businessName === 'string' ? businessName.trim() : '';
    if (name.length < 2 || name.length > 100) {
        throw new TestingBusinessError('The name must be 2 to 100 characters.', 400, 'NAME_INVALID');
    }
    return prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM "BusinessProfile" WHERE "bizId" = ${bizId} FOR UPDATE`;
        const before = await tx.businessProfile.findUnique({ where: { bizId }, select: MARK_SELECT });
        if (!before) throw new TestingBusinessError('Business not found.', 404, 'BUSINESS_NOT_FOUND');
        if (!before.isTesting) {
            throw new TestingBusinessError('Only a testing business is renamed here. A real one is renamed by its owner.', 409, 'NOT_A_TESTING_BUSINESS');
        }
        if (before.businessName === name) return before;
        const after = await tx.businessProfile.update({ where: { id: before.id }, data: { businessName: name }, select: MARK_SELECT });
        await audit(tx, {
            actorId: actor && actor.id,
            actorName: actor && actor.username,
            action: 'BUSINESS_TESTING_RENAMED',
            targetType: 'BUSINESS_PROFILE',
            targetId: before.id,
            metadata: { bizId: before.bizId, before: { businessName: before.businessName }, after: { businessName: name } },
            ipAddress,
        }, { throwOnError: true });
        return after;
    });
}

module.exports = {
    TESTING_NO_MONEY,
    TESTING_NO_MONEY_MESSAGE,
    REAL_BUSINESS,
    OF_REAL_BUSINESS,
    TestingBusinessError,
    isTesting,
    isClearedToTrade,
    withTestingTruth,
    testingTag,
    isAdminLookingIn,
    isTestingBusiness,
    setTestingMark,
    renameTestingBusiness,
};
