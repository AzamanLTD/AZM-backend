// src/sockets/groupRoom.js
// =============================================================================
// Who is in a group chat's live room, group_<groupId>. Everything posted to the
// group is sent to that room, so a socket left in it after its owner is removed
// keeps receiving the group's messages.
// =============================================================================

const logger = require('../config/logger');

const groupRoom = (groupId) => `group_${groupId}`;

/**
 * Put a socket in the group's room if its owner is an active member.
 *
 * Membership is read again after joining: a removal that committed during the
 * first read has already emptied the room of this user's sockets, so it would
 * miss this one. A removal that commits after the second read finds the socket
 * in the room and takes it out.
 *
 * @param {import('socket.io').Socket} socket
 * @param {string} groupId
 * @param {() => Promise<boolean>} isActiveMember reads the database
 * @returns {Promise<boolean>} whether the socket is in the room
 */
async function joinGroupRoom(socket, groupId, isActiveMember) {
    if (!(await isActiveMember())) return false;
    socket.join(groupRoom(groupId));
    let stillMember = false;
    try {
        stillMember = await isActiveMember();
    } finally {
        if (!stillMember) socket.leave(groupRoom(groupId));
    }
    return stillMember;
}

/**
 * Take every socket of a removed member out of the group's room. Call it once
 * the removal is committed and before anything else is sent to the room.
 *
 * Never throws: the removal already stands, and must not be reported as failed.
 */
function evictFromGroupRoom(io, groupId, userId) {
    if (!io) return;
    try {
        // This instance first, at once: with the Redis adapter the second call
        // only takes effect after a round trip. It reaches the other instances.
        io.local.in(`user_${userId}`).socketsLeave(groupRoom(groupId));
        io.in(`user_${userId}`).socketsLeave(groupRoom(groupId));
    } catch (err) {
        logger.error({ err, groupId, userId }, '[groupRoom] a removed member could not be taken out of the live room');
    }
}

/** Two people are no longer friends: neither stays in the live room of their chat. Never throws. */
function closeFriendRoom(io, friendshipId) {
    if (!io) return;
    const room = `friend_chat_${friendshipId}`;
    try {
        io.local.in(room).socketsLeave(room);
        io.in(room).socketsLeave(room);
    } catch (err) {
        logger.error({ err, friendshipId }, '[groupRoom] an ended friendship could not be taken out of its live room');
    }
}

module.exports = { joinGroupRoom, evictFromGroupRoom, closeFriendRoom };
