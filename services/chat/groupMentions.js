'use strict';

// Match the standalone tokens that the group composer inserts. Ignore links
// before looking for punctuation such as "(@name)" within them.
function handles(content, limit = 50) {
    const found = new Set();
    if (typeof content !== 'string' || !content.includes('@')) return found;
    const text = content.replace(/(?:\b[a-z][a-z0-9+.-]{0,20}:\/\/|\bwww\.)\S+/gi, ' ');
    const token = /(?:^|[\s(\[{"'])@([A-Za-z0-9_]{3,30})(?=$|[\s,!?;:)"'}\]]|\.(?=\s|$))/g;
    for (const match of text.matchAll(token)) {
        found.add(match[1].toLowerCase());
        if (found.size >= limit) break;
    }
    return found;
}

// An empty list is authoritative. A missing list belongs to old clients or
// a message without any @ text. Only server-authored metadata enters here.
async function bindMentions(prisma, groupId, content, previous) {
    if (previous?.metadata?.forwarded) return { mentionsV1: [] };
    if (!content?.includes('@') && !previous?.metadata?.mentionsV1 && !previous?.content?.includes('@')) return {};
    const tags = handles(content);
    const old = handles(previous?.content, Infinity);
    const resolved = new Map();
    // Unchanged tokens keep the original identity, even after a rename.
    // A previously unresolved handle cannot start naming a new owner on edit.
    for (const { handle, userId } of previous?.metadata?.mentionsV1 ?? []) {
        if (old.has(handle)) resolved.set(handle, userId);
    }
    const fresh = [...tags].filter((handle) => !old.has(handle));
    if (fresh.length) {
        const members = await prisma.groupMember.findMany({
            where: {
                groupId, removedAt: null,
                user: { isDeleted: false, username: { in: fresh, mode: 'insensitive' } },
            },
            select: { userId: true, user: { select: { username: true } } },
        });
        for (const member of members) {
            const handle = member.user.username.toLowerCase();
            if (!fresh.includes(handle)) continue;
            // Two case variants must never cause a guess or two notifications.
            resolved.set(handle, resolved.has(handle) ? null : member.userId);
        }
    }
    return { mentionsV1: [...tags].filter((handle) => resolved.get(handle))
        .map((handle) => ({ userId: resolved.get(handle), handle })) };
}

function mentionPayload(message) {
    const mentionsV1 = message.metadata?.mentionsV1;
    return Array.isArray(mentionsV1) && !message.deletedAt ? { metadata: { mentionsV1 } } : {};
}

module.exports = { bindMentions, mentionPayload, handles };
