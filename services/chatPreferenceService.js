// services/chatPreferenceService.js
// =============================================================================
// Chat mute and archive (2026-12-08).
//
// Each person can mute or archive a conversation for themselves: a direct chat
// (a Friendship) or a group chat. One ChatPreference row per person per
// conversation; no row means neither.
//
//   • Muted: chat pushes for that conversation are not sent to that person.
//     The message is still stored, counted unread and delivered live.
//   • Archived: a list flag only. A new message does not unarchive it.
//
// Reads used by the chat lists and the push paths never fail the caller: if
// the lookup fails (for example before infra/lib/chatPreferenceDdl.js has
// run) every conversation reads as not muted and not archived, and pushes go
// out as before.
// =============================================================================
'use strict';

const logger = require('../src/config/logger');

const NONE = Object.freeze({ muted: false, archived: false });

class ChatPreferenceError extends Error {
    constructor(status, code, message) {
        super(message);
        this.status = status;
        this.code = code;
    }
}

// Body of PUT .../chat-preferences: { muted?: boolean, archived?: boolean },
// at least one, booleans only, nothing else.
function parsePreferenceBody(body) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
        throw new ChatPreferenceError(400, 'CHAT_PREFERENCES_INVALID', 'Send muted and/or archived as true or false.');
    }
    const unknown = Object.keys(body).filter((k) => k !== 'muted' && k !== 'archived');
    if (unknown.length > 0) {
        throw new ChatPreferenceError(400, 'CHAT_PREFERENCES_INVALID', `Unknown field: ${unknown[0]}.`);
    }
    const patch = {};
    for (const k of ['muted', 'archived']) {
        if (body[k] === undefined) continue;
        if (typeof body[k] !== 'boolean') {
            throw new ChatPreferenceError(400, 'CHAT_PREFERENCES_INVALID', `${k} must be true or false.`);
        }
        patch[k] = body[k];
    }
    if (Object.keys(patch).length === 0) {
        throw new ChatPreferenceError(400, 'CHAT_PREFERENCES_EMPTY', 'Send muted and/or archived.');
    }
    return patch;
}

const toFlags = (row) => (row ? { muted: row.mutedAt != null, archived: row.archivedAt != null } : { ...NONE });

// Upsert one person's preference for one conversation. `conversation` is
// { friendshipId } or { groupId }. Only the fields in `patch` change; turning
// a flag on that is already on keeps its original time.
async function setPreference(prisma, userId, conversation, patch) {
    const key = conversation.friendshipId
        ? { userId_friendshipId: { userId, friendshipId: conversation.friendshipId } }
        : { userId_groupId: { userId, groupId: conversation.groupId } };
    const now = new Date();

    const write = async () => {
        const existing = await prisma.chatPreference.findUnique({ where: key });
        const data = {};
        if (patch.muted !== undefined) data.mutedAt = patch.muted ? (existing?.mutedAt || now) : null;
        if (patch.archived !== undefined) data.archivedAt = patch.archived ? (existing?.archivedAt || now) : null;
        if (existing) {
            return prisma.chatPreference.update({ where: key, data });
        }
        return prisma.chatPreference.create({ data: { userId, ...conversation, ...data } });
    };

    try {
        return toFlags(await write());
    } catch (err) {
        // Two taps at once: the other one created the row first. Apply ours on top.
        if (err && err.code === 'P2002') return toFlags(await write());
        throw err;
    }
}

// Map of conversation id -> { muted, archived } for one person. `field` is
// 'friendshipId' or 'groupId'. One query; conversations with no row are left
// out (callers default to NONE).
async function preferencesFor(prisma, userId, field, ids) {
    const out = new Map();
    if (!ids || ids.length === 0) return out;
    try {
        const rows = await prisma.chatPreference.findMany({
            where: { userId, [field]: { in: ids } },
            select: { [field]: true, mutedAt: true, archivedAt: true },
        });
        for (const r of rows) out.set(r[field], toFlags(r));
    } catch (err) {
        logger.warn({ err }, '[chatPreference] list lookup failed; showing chats as not muted / not archived');
    }
    return out;
}

// Set of the given userIds who muted this conversation. One query. On a
// failed lookup, nobody counts as muted (pushes go out as before).
async function mutedUserIds(prisma, conversation, userIds) {
    const out = new Set();
    if (!userIds || userIds.length === 0) return out;
    try {
        const rows = await prisma.chatPreference.findMany({
            where: { ...conversation, userId: { in: userIds }, mutedAt: { not: null } },
            select: { userId: true },
        });
        for (const r of rows) out.add(r.userId);
    } catch (err) {
        logger.warn({ err }, '[chatPreference] mute lookup failed; sending pushes as usual');
    }
    return out;
}

module.exports = {
    NONE,
    ChatPreferenceError,
    parsePreferenceBody,
    setPreference,
    preferencesFor,
    mutedUserIds,
};
