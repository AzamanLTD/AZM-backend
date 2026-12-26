const logger = require('../src/config/logger');
const { shareLink } = require('../src/config/shareLinks');
const { IdentityService, IdentityError } = require('../services/identity/identity.service');
const { teamBadgesFor } = require('../services/teamBadgeService');
const { inviteCodeOf } = require('../services/onboarding/referralService');
 
// POST /api/contacts/sync
// Body: { hashedPhones: string[] } -- client computes SHA-256 BEFORE sending;
// the server never sees a raw phone number it didn't already have.
// Kept for older clients. Who may be found is decided by the same rule as
// POST /api/users/discover (verified, discoverable, not deleted, not blocked).
exports.syncContacts = async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        const { hashedPhones } = req.body;
        if (!Array.isArray(hashedPhones) || hashedPhones.length === 0) {
            return res.status(400).json({ success: false, message: 'hashedPhones array required' });
        }
        const visible = await new IdentityService(prisma).findVisibleByHashes(req.user.id, [...new Set(hashedPhones.map(String))]);
        const badges = await teamBadgesFor(prisma, visible.map(({ user }) => user.id));
        const matches = visible.map(({ user }) => ({
            id: user.id, azamanId: user.azamanId, username: user.username, displayName: user.displayName, profilePictureUrl: user.profilePictureUrl,
            teamBadge: badges.get(user.id) || null,
        }));
        res.json({ success: true, matches });
    } catch (err) {
        if (err instanceof IdentityError) return res.status(err.httpStatus).json({ success: false, message: err.message, errorCode: err.code });
        logger.error({ err: err }, '[syncContacts]');
        res.status(500).json({ success: false, message: 'Sync failed' });
    }
};
 
// GET /api/contacts/recent -- union of most-recently-active friendships +
// group memberships, capped at 12, feeds the "Recent" rail.
exports.getRecent = async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        const userId = req.user.id;
        const friendships = await prisma.friendship.findMany({
            where: { status: 'ACCEPTED', OR: [{ requesterId: userId }, { addresseeId: userId }] },
            orderBy: { updatedAt: 'desc' },
            take: 12,
            include: {
                requester: { select: { id: true, username: true, displayName: true, profilePictureUrl: true } },
                addressee: { select: { id: true, username: true, displayName: true, profilePictureUrl: true } },
            },
        });
        const otherOf = f => (f.requesterId === userId ? f.addressee : f.requester);
        const badges = await teamBadgesFor(prisma, friendships.map(f => otherOf(f).id));
        const recent = friendships.map(f => {
            const other = otherOf(f);
            return { friendshipId: f.id, userId: other.id, username: other.username, displayName: other.displayName, profilePictureUrl: other.profilePictureUrl, teamBadge: badges.get(other.id) || null, updatedAt: f.updatedAt };
        });
        res.json({ success: true, recent });
    } catch (err) {
        res.status(500).json({ success: false, message: 'Failed to load recent contacts' });
    }
};
 
// GET /api/contacts/invite -- deep link for share_plus on the client.
exports.getInviteLink = async (req, res) => {
    try {
        const person = await req.app.get('prisma').user.findUnique({
            where: { id: req.user.id }, select: { influencerCode: true, username: true, azamanId: true },
        });
        const code = person ? inviteCodeOf(person) : null;
        // Somebody who has not picked a handle has no invite code yet, but
        // everybody has an Azaman number.
        const link = code ? shareLink('/invite/' + code) : person?.azamanId ? shareLink('/id/' + person.azamanId) : '';
        res.json({ success: true, link });
    } catch (err) {
        res.status(500).json({ success: false, message: 'Failed to build invite link' });
    }
};
