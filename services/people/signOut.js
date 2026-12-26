// services/people/signOut.js — close an account on every phone and browser, for
// somebody who lost one or sees a sign-in that was not theirs.
'use strict';

const { audit } = require('../../utils/audit');
const { SupportError } = require('../support/rules');
const { revokeAllForUser } = require('../authTokenService');

async function signOutEverywhere(prisma, id, { actor, ipAddress, conversationId = null }) {
    const userId = Number(id);
    const person = Number.isInteger(userId) && userId > 0
        ? await prisma.user.findUnique({ where: { id: userId }, select: { id: true, role: true, isDeleted: true } }) : null;
    if (!person || person.isDeleted) throw new SupportError(404, 'USER_NOT_FOUND', 'There is no such person.');
    if (person.id === actor.id) throw new SupportError(409, 'YOURSELF', 'Sign yourself out in your own settings.');
    // Taking an administrator out of the portal is for those who manage roles.
    if (person.role === 'ADMIN') throw new SupportError(403, 'IS_ADMIN', 'An administrator is signed out from Admin people.');
    // Written first: what cannot be written down does not happen.
    await audit(prisma, {
        actorId: actor.id, actorName: actor.username, action: 'SIGN_OUT_EVERYWHERE', targetType: 'USER', targetId: String(userId), ipAddress,
        metadata: conversationId ? { conversationId } : {},
    }, { throwOnError: true });
    const { revokedCount } = await revokeAllForUser(prisma, userId);
    return { signedOut: revokedCount };
}

module.exports = { signOutEverywhere };
