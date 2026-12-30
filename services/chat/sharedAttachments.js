'use strict';

const { isOurMedia } = require('../ourMedia');
const { linkIn } = require('../messagePreview');
const cipher = require('../crypto/fieldCipher');

class InvalidCursor extends Error {}

// A continuation selects a position, never a chat or user. Both queries
// independently use the authenticated pair and the requested friendship.
function cursorFor(scope, row) {
    // The last scanned row can be a hidden legacy attachment. Do not
    // disclose its id or timestamp, including on a fully filtered page.
    const token = cipher.encrypt(JSON.stringify([scope, row.createdAt, row.source, row.id]));
    if (!cipher.isEncrypted(token)) throw new Error('Private cursor unavailable');
    return Buffer.from(token).toString('base64url');
}

function readCursor(scope, value) {
    if (value == null || value === '') return null;
    if (typeof value !== 'string' || value.length > 1024 || !/^[\w-]+$/.test(value)) throw new InvalidCursor();
    let fields;
    try {
        const token = Buffer.from(value, 'base64url').toString('utf8');
        if (!cipher.isEncrypted(token) || Buffer.from(token).toString('base64url') !== value) throw new InvalidCursor();
        fields = JSON.parse(cipher.decrypt(token));
    } catch {
        throw new InvalidCursor();
    }
    if (!Array.isArray(fields) || fields.length !== 4) throw new InvalidCursor();
    const [key, stamp, source, id] = fields;
    const createdAt = new Date(stamp);
    if (key !== scope || !Number.isFinite(createdAt.getTime()) || createdAt.toISOString() !== stamp ||
        !['DIRECT', 'TICKET', 'GROUP'].includes(source) || typeof id !== 'string' || !/^[\w-]{1,128}$/.test(id)) {
        throw new InvalidCursor();
    }
    return { createdAt, source, id };
}

// Newest first. At an equal timestamp DIRECT precedes TICKET, then each
// table orders its own ids descending. No cursor row needs to still exist.
function after(source, cursor) {
    if (!cursor) return {};
    const { createdAt, id } = cursor;
    if (source !== cursor.source) return source === 'DIRECT'
        ? { createdAt: { lt: createdAt } } : { createdAt: { lte: createdAt } };
    return { OR: [{ createdAt: { lt: createdAt } }, { createdAt, id: { lt: id } }] };
}

function webLink(value) {
    if (typeof value !== 'string' || value.length > 2048 || !/^https?:\/\//i.test(value) || /[\s\\]/.test(value)) return null;
    try {
        const url = new URL(value);
        return url.username || url.password || url.href.length > 2048 ? null : url.href;
    } catch {
        return null;
    }
}

function visibleItem(row, context) {
    if (row.metadata?.e2ee) return null;
    const type = row.messageType || row.type;
    const item = {
        source: row.source, ...context, id: row.id,
        ...(row.source === 'GROUP' ? {} : { ticketId: row.ticketId ?? null }),
        senderId: row.senderId, type, createdAt: row.createdAt, expiresAt: row.expiresAt ?? null,
    };
    if (type === 'LINK') {
        // An edit replaces the words but may leave the old URL or card
        // behind. Never recover it from metadata, an image, or editedContent.
        const link = webLink(linkIn({ type, content: row.content, mediaUrl: row.editedAt ? null : row.mediaUrl }));
        if (!link) return null;
        const card = row.linkPreview;
        const samePage = !row.editedAt && webLink(card?.url) === link;
        return {
            ...item, content: link, mediaUrl: null, mediaMimeType: null, mediaSize: null,
            linkPreview: samePage ? {
                url: link,
                title: typeof card.title === 'string' ? card.title.slice(0, 200) : null,
                siteName: typeof card.siteName === 'string' ? card.siteName.slice(0, 60) : null,
            } : null,
        };
    }
    if (!isOurMedia(row.mediaUrl)) return null;
    return {
        ...item, mediaUrl: row.mediaUrl, mediaMimeType: row.mediaMimeType, mediaSize: row.mediaSize,
        ...(type === 'DOCUMENT' ? { content: row.content, linkPreview: null }
            : { mediaType: row.mediaType, mediaDuration: row.mediaDuration }),
    };
}

async function sourcePage(model, source, { where, select, cursor, take }) {
    const rows = await model.findMany({
        where: { AND: [where, after(source, cursor)] }, select,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take,
    });
    return rows.map(row => ({ ...row, source }));
}

function optionsFor(prefix, query, media) {
    const limit = Math.min(Math.max(parseInt(query.limit, 10) || 50, 1), 100);
    const type = String(query.type || '').toUpperCase();
    const types = media ? (['IMAGE', 'VIDEO'].includes(type) ? [type] : ['IMAGE', 'VIDEO']) : ['DOCUMENT', 'LINK'];
    const scope = [...prefix, ...types].join(':');
    const cursor = readCursor(scope, query.cursor);
    // Never scan an unbounded history to fill a page of usable legacy rows.
    const budget = Math.max(32, limit);
    const options = { take: budget + 1, cursor };
    const common = {
        id: true, senderId: true, createdAt: true, metadata: true,
        mediaUrl: true, mediaMimeType: true, mediaSize: true,
        ...(media ? { mediaType: true, mediaDuration: true } : { content: true, linkPreview: true, editedAt: true }),
    };
    return { options, common, types, scope, limit, budget };
}

async function sharedAttachments(prisma, friendship, query, media) {
    const { id: friendshipId, requesterId, addresseeId } = friendship;
    const page = optionsFor(['chat-vault-v1', friendshipId], query, media);
    const { options, common, types } = page;
    const accepted = { status: 'ACCEPTED', requesterId, addresseeId };
    const pair = (a, b) => [
        { [a]: requesterId, [b]: addresseeId }, { [a]: addresseeId, [b]: requesterId },
    ];
    const pages = await Promise.all([
        sourcePage(prisma.directMessage, 'DIRECT', {
            ...options,
            where: {
                friendshipId, friendship: accepted, deletedAt: null, messageType: { in: types },
                OR: pair('senderId', 'receiverId'),
                AND: [{ OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] }],
            },
            select: { ...common, messageType: true, expiresAt: true },
        }),
        sourcePage(prisma.ticketMessage, 'TICKET', {
            ...options,
            where: {
                type: { in: types }, deletedAt: null, senderId: { in: [requesterId, addresseeId] },
                ticket: {
                    friendshipId, friendship: accepted, businessProfileId: null,
                    OR: pair('creatorId', 'counterpartyId'),
                },
            },
            select: { ...common, type: true, ticketId: true },
        }),
    ]);
    // Stable sort preserves the database collation within each source.
    const merged = pages.flat().sort((a, b) => b.createdAt - a.createdAt);
    return pageOf(merged, { friendshipId }, page);
}

async function sharedGroupAttachments(prisma, groupId, userId, query, media) {
    if (!groupId || !Number.isSafeInteger(userId) || userId < 1) return null;
    const member = await prisma.groupMember.findUnique({
        where: { groupId_userId: { groupId, userId } },
        select: { id: true, joinedAt: true, removedAt: true },
    });
    if (!member || member.removedAt) return null;
    // Group history is shared with current members, including earlier posts.
    // joinedAt binds the continuation to this particular membership. Recheck
    // it on the message query in case the member left during the lookup.
    const page = optionsFor(['group-vault-v1', groupId, member.id, member.joinedAt.toISOString()], query, media);
    const rows = await sourcePage(prisma.groupMessage, 'GROUP', {
        ...page.options,
        where: {
            groupId, type: { in: page.types }, senderId: { not: null }, deletedAt: null,
            OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
            group: { members: { some: { id: member.id, userId, joinedAt: member.joinedAt, removedAt: null } } },
        },
        select: { ...page.common, type: true, expiresAt: true },
    });
    return pageOf(rows, { groupId }, page);
}

function pageOf(merged, context, { scope, limit, budget }) {
    const now = new Date();
    const items = [];
    let scanned = 0;
    while (scanned < budget && scanned < merged.length) {
        const row = merged[scanned];
        const item = row.expiresAt && row.expiresAt <= now ? null : visibleItem(row, context);
        if (item && items.length === limit) break;
        if (item) items.push(item);
        scanned++;
    }
    const hasMore = scanned < merged.length;
    return { items, count: items.length, hasMore, nextCursor: hasMore ? cursorFor(scope, merged[scanned - 1]) : null };
}

module.exports = { sharedAttachments, sharedGroupAttachments, InvalidCursor };
