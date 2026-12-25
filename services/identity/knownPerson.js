// services/identity/knownPerson.js
// =============================================================================
// Do these two people know each other here? Decides how much of a person a
// profile shows, and who may ring whom. Blocks are asked separately
// (services/userBlockService.js) and always win.
// =============================================================================
'use strict';

/** Two people who are friends now. */
async function areFriends(prisma, a, b) {
    return Boolean(await prisma.friendship.findFirst({
        where: { status: 'ACCEPTED', OR: [{ requesterId: a, addresseeId: b }, { requesterId: b, addresseeId: a }] },
        select: { id: true },
    }));
}

/**
 * Has `other` given `me` a reason to see who they are: a friendship, a friend
 * request they sent me, a chat in which they wrote to me, or a group we are
 * both in? What I did alone, such as opening a chat or asking them, is none.
 */
async function isKnownTo(prisma, me, other) {
    if (await areFriends(prisma, me, other)) return true;
    const asked = await prisma.friendship.findFirst({ where: { status: 'PENDING', requesterId: other, addresseeId: me }, select: { id: true } });
    if (asked) return true;
    const wrote = await prisma.conversation.findFirst({
        where: { type: 'PERSONAL', participants: { some: { id: me } }, messages: { some: { senderId: other } } },
        select: { id: true },
    });
    if (wrote) return true;
    return Boolean(await prisma.groupChat.findFirst({
        where: { AND: [me, other].map((userId) => ({ members: { some: { userId, removedAt: null } } })) },
        select: { id: true },
    }));
}

module.exports = { areFriends, isKnownTo };
