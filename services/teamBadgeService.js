// services/teamBadgeService.js
// =============================================================================
// The badge beside a person's name: 'ADMIN', 'DEV' or null.
//
//   - ADMIN is worked out from the live account (role ADMIN). It is never
//     stored here and nobody can give or remove it as a badge.
//   - DEV is an AzamanTeamRole row with the role DEV, given and removed by
//     staff (services/azamanTeamService.js). No other team role shows it.
//   - Only an active, undeleted account shows either. Someone who is both
//     shows ADMIN.
//
// The badge is decoration. It grants nothing, and no permission check may read
// it: rights come from middleware/requireEffectivePermission.js.
//
// Answers carry `teamBadge` on a person, or `senderTeamBadge` on a message that
// names its sender in flat fields. The role behind it never leaves this file.
// =============================================================================
'use strict';

const logger = require('../src/config/logger');

const ACTIVE_ACCOUNT = Object.freeze({ isDeleted: false, banStatus: 'ACTIVE' });

/**
 * The badges among these people: one query, however many they are. Someone
 * without a badge is not in the map. A failed lookup shows no badge and never
 * stops the chat or list that asked. Do not call it inside a transaction: a
 * failed query there would end the transaction.
 *
 * @returns {Promise<Map<number, 'ADMIN'|'DEV'>>}
 */
async function teamBadgesFor(prisma, userIds) {
    const ids = [...new Set((userIds || []).map(Number))].filter((id) => Number.isInteger(id) && id > 0);
    if (ids.length === 0) return new Map();
    try {
        const holders = await prisma.user.findMany({
            where: { id: { in: ids }, ...ACTIVE_ACCOUNT, OR: [{ role: 'ADMIN' }, { azamanTeamRoles: { some: { role: 'DEV' } } }] },
            select: { id: true, role: true },
        });
        return new Map(holders.map((u) => [u.id, u.role === 'ADMIN' ? 'ADMIN' : 'DEV']));
    } catch (err) {
        logger.warn({ err }, '[teamBadge] lookup failed; no badge is shown');
        return new Map();
    }
}

/** One person's badge. */
async function teamBadgeOf(prisma, userId) {
    return (await teamBadgesFor(prisma, [userId])).get(Number(userId)) || null;
}

/**
 * Set `teamBadge` on each of these people, in place. Each needs its `id`; a
 * missing person (a system message has no sender) is passed over.
 */
async function addTeamBadges(prisma, people) {
    const present = people.filter(Boolean);
    const badges = await teamBadgesFor(prisma, present.map((p) => p.id));
    for (const person of present) person.teamBadge = badges.get(person.id) || null;
}

module.exports = { ACTIVE_ACCOUNT, teamBadgesFor, teamBadgeOf, addTeamBadges };
