// middleware/loyaltyBusinessAccess.js
// =============================================================================
// Who may run a business's loyalty programmes.
//
// The loyalty routes name the business in the URL (/business/:businessId/...).
// A signed-in user is not enough: the caller must be acting for THAT business.
//
//   • services/businessActor resolves who the caller acts for (the owner, an
//     ACTIVE employee through their own employment, or an admin looking in on
//     a business through the validated x-admin-business-id scope) and with
//     which rights. The URL business must be that business, and the caller
//     must hold one of the rights asked for (the owner holds them all).
//   • An owner of several businesses acts for the oldest one everywhere
//     (services/ownedBusiness), so a programme of one of their other
//     businesses would be refused by that rule alone. The owner of the URL
//     business is therefore also let through directly: they own it.
//
// Anyone else is refused with 403 and nothing is changed.
// =============================================================================

const logger = require('../src/config/logger');
const { resolveBusinessActor } = require('../services/businessActor');

// Creating, editing and deleting a programme is promotions work.
const PROGRAM_RIGHTS = ['marketing.promotions.manage'];
// Stamping a card happens at the counter: the staff who take orders may stamp,
// as may whoever runs the programmes.
const STAMP_RIGHTS = ['marketing.promotions.manage', 'orders.manage'];

/**
 * May the caller act on the loyalty programmes of `businessId` with one of
 * `anyOf`? Resolves to true or false; never trusts a caller-supplied id
 * beyond comparing it with the business the caller is resolved to.
 */
async function canManageLoyalty(req, businessId, anyOf) {
    if (!req.user?.id || !businessId) return false;
    const prisma = req.app.get('prisma');

    const actor = await resolveBusinessActor(prisma, req, { anyOf });
    if (actor && String(actor.businessProfileId) === String(businessId)) return true;

    // An owner of several businesses: they own the URL business itself.
    // (Never for an admin looking in on a business: their scope decided above.)
    if (!req.adminBusinessScope) {
        const owned = await prisma.businessProfile.findFirst({
            where: { id: String(businessId), userId: req.user.id },
            select: { id: true },
        });
        if (owned) return true;
    }
    return false;
}

function requireLoyaltyStaff(anyOf) {
    return async (req, res, next) => {
        try {
            if (!req.user?.id) {
                return res.status(401).json({ success: false, message: 'Authentication required.' });
            }
            if (!(await canManageLoyalty(req, req.params.businessId, anyOf))) {
                return res.status(403).json({
                    success: false,
                    message: 'You are not authorised to manage loyalty for this business.',
                });
            }
            return next();
        } catch (err) {
            logger.error('[loyaltyBusinessAccess]', err);
            const status = err.status || err.statusCode || 500;
            return res.status(status === 503 ? 503 : 500).json({ success: false, message: 'Permission check failed.' });
        }
    };
}

module.exports = { requireLoyaltyStaff, canManageLoyalty, PROGRAM_RIGHTS, STAMP_RIGHTS };
