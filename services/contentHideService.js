// services/contentHideService.js
// =============================================================================
// What Azaman does about a reported thing: hide it, and put it back.
//
//   - Hidden is never deleted. ContentHide keeps who, why and what was changed.
//   - Each kind is hidden the way the rest of the server already treats a thing
//     that is not there, so no list, search, share link or shop page needs to
//     know why:
//       a message        deletedAt            a business   suspended
//       a story, review  hiddenAt             a product    hiddenAt, off the shelf
//       a person, group  picture and words taken off; the account stays
//   - The report, the hiding, a ban and the audit row are written together or
//     not at all. The person is told afterwards, with the reason and how to
//     answer; never who reported them.
// =============================================================================
'use strict';

const { randomUUID } = require('crypto');
const { Prisma } = require('@prisma/client');
const logger = require('../src/config/logger');
const { audit } = require('../utils/audit');
const { ContentReportError } = require('./contentReportService');
const { refreshRating } = require('./businessReviewService');

const ACTIONS = ['HIDE', 'HIDE_AND_WARN', 'HIDE_AND_BAN'];
const DAY = 24 * 60 * 60 * 1000;
const BANS = {
    BAN_24H: { banStatus: 'BANNED_24H', days: 1 },
    BAN_1W: { banStatus: 'BANNED_1W', days: 7 },
    BAN_INDEF: { banStatus: 'BANNED_INDEF', days: null },
};
const MAX_REASON = 500;

const refuse = (status, code, message) => { throw new ContentReportError(status, code, message); };
const notThere = () => refuse(409, 'CONTENT_GONE', 'This is no longer there.');
const sameTime = (a, b) => Boolean(a && b) && a.getTime() === b.getTime();
/** The fields of `row` that hold something, for `before`. */
const filled = (row, names) => Object.fromEntries(names.filter((n) => row[n] != null).map((n) => [n, row[n]]));
/** What `before` holds, only where the person has not put something new. */
const stillEmpty = (row, before) => Object.fromEntries(Object.entries(before || {}).filter(([n]) => row[n] == null));

function message(model, field, room, context) {
    return {
        what: 'message',
        async hide(tx, id, now) {
            const row = await tx[model].findUnique({ where: { id }, select: { deletedAt: true } });
            if (!row || row.deletedAt) notThere();
            await tx[model].update({ where: { id }, data: { deletedAt: now } });
            return {};
        },
        // Deleted by its writer in the meantime: then it stays deleted.
        async putBack(tx, id, hide) {
            const { count } = await tx[model].updateMany({ where: { id, deletedAt: hide.hiddenAt }, data: { deletedAt: null } });
            if (count !== 1) notThere();
        },
        async tell({ prisma, io }, id, now) {
            const row = await prisma[model].findUnique({ where: { id }, select: { [field]: true } });
            if (row) io?.to(`${room}_${row[field]}`).emit('message_deleted', { messageId: id, deletedAt: now, context });
        },
    };
}

const story = {
    what: 'story',
    id: Number,
    // Copies kept in highlights go too, and are kept in `before`.
    async hide(tx, id, now) {
        const { count } = await tx.story.updateMany({ where: { id, hiddenAt: null, expiresAt: { gt: now } }, data: { hiddenAt: now } });
        if (count !== 1) notThere();
        const highlights = await tx.storyHighlightItem.findMany({
            where: { storyId: id }, select: { highlightId: true, mediaUrl: true, mediaType: true, caption: true, audience: true, addedAt: true },
        });
        await tx.storyHighlightItem.deleteMany({ where: { storyId: id } });
        return highlights.length ? { highlights } : {};
    },
    async putBack(tx, id, hide) {
        const { count } = await tx.story.updateMany({ where: { id, hiddenAt: { not: null }, expiresAt: { gt: new Date() } }, data: { hiddenAt: null } });
        if (count !== 1) refuse(409, 'CONTENT_GONE', 'The day of this story is over, so there is nothing to put back.');
        const kept = hide.before?.highlights || [];
        const there = new Set((await tx.storyHighlight.findMany({
            where: { id: { in: kept.map((h) => h.highlightId) } }, select: { id: true },
        })).map((h) => h.id));
        const rows = kept.filter((h) => there.has(h.highlightId)).map((h) => ({ ...h, storyId: id }));
        if (rows.length) await tx.storyHighlightItem.createMany({ data: rows });
    },
    async tell({ prisma, io }, id) {
        const row = await prisma.story.findUnique({ where: { id }, select: { id: true, userId: true, businessProfileId: true } });
        const StoryService = require('./storyService');
        if (row) await new StoryService(io, prisma).announceRemoval(row);
    },
};

/** Fields a person or a group shows to others, taken off while hidden. */
function words(model, what, names, blank = {}) {
    return {
        what,
        async hide(tx, id) {
            const row = await tx[model].findUnique({ where: { id }, select: Object.fromEntries(names.map((n) => [n, true])) });
            if (!row) notThere();
            const before = filled(row, names);
            if (Object.keys(before).length === 0) refuse(409, 'NOTHING_TO_HIDE', 'There is no picture or text to hide here.');
            await tx[model].update({ where: { id }, data: { ...Object.fromEntries(names.map((n) => [n, null])), ...blank } });
            return before;
        },
        async putBack(tx, id, hide) {
            const row = await tx[model].findUnique({ where: { id }, select: Object.fromEntries(names.map((n) => [n, true])) });
            if (!row) notThere();
            for (const [n, v] of Object.entries(blank)) if (row[n] === v) row[n] = null;
            const data = stillEmpty(row, hide.before);
            if (Object.keys(data).length) await tx[model].update({ where: { id }, data });
        },
    };
}

/** The shop whose public page shows this; its kept copy is made again. */
const shopOf = (model) => async (prisma, id) => (await prisma[model].findUnique({ where: { id }, select: { businessProfileId: true } }))?.businessProfileId;

const KINDS = {
    DIRECT_MESSAGE: message('directMessage', 'friendshipId', 'friend_chat', 'friend'),
    GROUP_MESSAGE: message('groupMessage', 'groupId', 'group', 'group'),
    STORY: story,
    BUSINESS_STORY: story,
    USER: { ...words('user', 'profile picture and words', ['displayName', 'bio', 'profilePictureUrl']), id: Number },
    GROUP: words('groupChat', 'group\'s name and picture', ['name', 'description', 'avatarUrl'], { name: 'Group' }),

    REVIEW: {
        what: 'review',
        async hide(tx, id, now) {
            const row = await tx.businessReview.findUnique({ where: { id }, select: { businessProfileId: true, hiddenAt: true } });
            if (!row || row.hiddenAt) notThere();
            await tx.businessReview.update({ where: { id }, data: { hiddenAt: now } });
            await refreshRating(tx, row.businessProfileId);
            return {};
        },
        async putBack(tx, id) {
            const row = await tx.businessReview.findUnique({ where: { id }, select: { businessProfileId: true } });
            if (!row) notThere();
            await tx.businessReview.update({ where: { id }, data: { hiddenAt: null } });
            await refreshRating(tx, row.businessProfileId);
        },
        page: shopOf('businessReview'),
    },

    PRODUCT: {
        what: 'product',
        async hide(tx, id, now) {
            const row = await tx.businessProduct.findUnique({ where: { id }, select: { isActive: true, hiddenAt: true } });
            if (!row || row.hiddenAt) notThere();
            await tx.businessProduct.update({ where: { id }, data: { hiddenAt: now, isActive: false } });
            return { isActive: row.isActive };
        },
        async putBack(tx, id, hide) {
            const { count } = await tx.businessProduct.updateMany({ where: { id }, data: { hiddenAt: null, isActive: hide.before?.isActive === true } });
            if (count !== 1) notThere();
        },
        page: shopOf('businessProduct'),
    },

    BUSINESS: {
        what: 'business page',
        right: 'business.manage',
        async hide(tx, id, now, reason) {
            const { count } = await tx.businessProfile.updateMany({ where: { id, isSuspended: false }, data: { isSuspended: true, suspendReason: reason } });
            if (count !== 1) refuse(409, 'CONTENT_GONE', 'This business is already suspended.');
            return {};
        },
        async putBack(tx, id) {
            const { count } = await tx.businessProfile.updateMany({ where: { id }, data: { isSuspended: false, suspendReason: null } });
            if (count !== 1) notThere();
        },
        page: async (prisma, id) => id,
    },
};

const idFor = (kind, targetId) => (kind.id ? kind.id(targetId) : targetId);
const keyOf = ({ targetType, targetId }) => `${targetType}:${targetId}`;

function reasonOf(value) {
    const text = typeof value === 'string' ? value.replace(/\0/g, '').trim() : '';
    if (!text) refuse(400, 'REASON_REQUIRED', 'Write the reason. The person reads it.');
    if (text.length > MAX_REASON) refuse(400, 'REASON_TOO_LONG', `Keep the reason to ${MAX_REASON} characters.`);
    return text;
}

/** The person to ban, refused when it is nobody, the administrator themselves or another administrator. */
async function banned(tx, { userId, ban, actor, now }) {
    const { banStatus, days } = BANS[ban];
    if (!userId) refuse(409, 'NOBODY_TO_BAN', 'There is no account behind this. Hide it without a ban.');
    const person = await tx.user.findUnique({ where: { id: userId }, select: { role: true, isDeleted: true } });
    if (!person || person.isDeleted) refuse(409, 'NOBODY_TO_BAN', 'This account is closed. Hide it without a ban.');
    if (userId === actor.id || person.role === 'ADMIN') refuse(409, 'CANNOT_BAN_ADMIN', 'This is an administrator. Take the administrator role away first.');
    const banUntil = days === null ? null : new Date(now.getTime() + days * DAY);
    await tx.user.update({ where: { id: userId }, data: { banStatus, banUntil } });
    return { banStatus, banUntil };
}

const raced = (err) => {
    if (err?.code === 'P2002') refuse(409, 'REPORT_CHANGED', 'Someone else just hid this. Refresh and look again.');
    throw err;
};

/** After the change is saved: a failure here never undoes it. */
async function quietly(what, run) {
    try { await run(); } catch (err) { logger.error({ err }, `[contentHide] ${what} failed after the change was saved`); }
}

function tellPerson(notifications, userId, { title, body }) {
    if (!userId) return null;
    return notifications.sendNotification({ userId, title, body, category: 'ADMIN_SYSTEM', actionPayload: { action: 'OPEN_SUPPORT' } });
}

const refreshShop = (kind, { prisma, refreshPage }, id) => quietly('refreshing the public page', async () => {
    const shop = await kind.page?.(prisma, id);
    if (shop) await refreshPage(shop);
});

/**
 * Hide what a report is about, and finish every unfinished report of it.
 * `holds(right)` says whether the acting administrator has a right.
 */
async function hideReported({ prisma, io, notifications, refreshPage }, { reportId, actor, ipAddress, holds, action, ban, reason: given }) {
    if (!ACTIONS.includes(action)) refuse(400, 'INVALID_ACTION', `Choose one of ${ACTIONS.join(', ')}.`);
    if (action === 'HIDE_AND_BAN' && !Object.hasOwn(BANS, ban)) refuse(400, 'INVALID_BAN', `Choose how long: ${Object.keys(BANS).join(', ')}.`);
    const reason = reasonOf(given);
    const now = new Date();

    const done = await prisma.$transaction(async (tx) => {
        const report = await tx.contentReport.findUnique({ where: { id: reportId } });
        if (!report) refuse(404, 'REPORT_NOT_FOUND', 'Report not found.');
        const kind = KINDS[report.targetType];
        if (kind.right && !holds(kind.right)) refuse(403, 'RIGHT_REQUIRED', `Admin permission required: ${kind.right}`);
        const already = await tx.contentHide.findUnique({ where: { openKey: keyOf(report) }, select: { id: true } });
        if (already && action !== 'HIDE_AND_BAN') refuse(409, 'ALREADY_HIDDEN', 'This is hidden already.');

        let hideId = already?.id;
        if (!already) {
            const before = await kind.hide(tx, idFor(kind, report.targetId), now, reason);
            hideId = randomUUID();
            await tx.contentHide.create({
                data: {
                    id: hideId, targetType: report.targetType, targetId: report.targetId, targetUserId: report.targetUserId,
                    reportId, openKey: keyOf(report), before: Object.keys(before).length ? before : Prisma.DbNull, reason, hiddenById: actor.id, hiddenAt: now,
                },
            });
        }
        const closed = await tx.contentReport.updateMany({
            where: { OR: [{ id: reportId }, { targetType: report.targetType, targetId: report.targetId, status: { in: ['OPEN', 'REVIEWING'] } }] },
            data: { status: 'ACTIONED', openKey: null, reviewedById: actor.id, reviewedAt: now },
        });
        const banning = action === 'HIDE_AND_BAN' ? await banned(tx, { userId: report.targetUserId, ban, actor, now }) : null;
        const row = { actorId: actor.id, actorName: actor.username, ipAddress };
        await audit(tx, {
            ...row, action: 'HIDE_CONTENT', targetType: report.targetType, targetId: report.targetId,
            metadata: { reportId, hideId, action, reason, targetUserId: report.targetUserId, reportsFinished: closed.count },
        }, { throwOnError: true });
        if (banning) {
            await audit(tx, {
                ...row, action: 'BAN_USER', targetType: 'USER', targetId: String(report.targetUserId),
                metadata: { banAction: ban, reason, reportId, ...banning },
            }, { throwOnError: true });
        }
        return { kind, report, hideId, banning, wasHidden: Boolean(already) };
    }).catch(raced);

    const { kind, report, banning, wasHidden } = done;
    const id = idFor(kind, report.targetId);
    if (!wasHidden) {
        await quietly('telling the apps', () => kind.tell?.({ prisma, io }, id, now));
        await refreshShop(kind, { prisma, refreshPage }, id);
    }
    const rule = action === 'HIDE_AND_WARN' ? ' If it happens again, your account can be closed.' : '';
    await quietly('telling the person', () => tellPerson(notifications, report.targetUserId, banning
        ? { title: 'Your account is restricted', body: `${reason} If you think this is a mistake, write to us.` }
        : { title: `We hid your ${kind.what}`, body: `${reason}${rule} If you think this is a mistake, write to us.` }));
    if (banning) {
        await quietly('ending the open connections', async () => {
            io?.to(`user_${report.targetUserId}`).emit('account_restricted', { ...banning, reason });
            io?.in(`user_${report.targetUserId}`).disconnectSockets();
        });
    }
    return { hideId: done.hideId, finished: true, ...(banning || {}) };
}

/** Undo a hiding. A ban given with it stays until it is lifted on the person's page. */
async function putBack({ prisma, notifications, refreshPage }, { hideId, actor, ipAddress, holds, reason: given }) {
    const reason = reasonOf(given);
    const { kind, hide } = await prisma.$transaction(async (tx) => {
        const row = await tx.contentHide.findUnique({ where: { id: hideId } });
        if (!row) refuse(404, 'HIDE_NOT_FOUND', 'This was not found.');
        const k = KINDS[row.targetType];
        if (k.right && !holds(k.right)) refuse(403, 'RIGHT_REQUIRED', `Admin permission required: ${k.right}`);
        const { count } = await tx.contentHide.updateMany({
            where: { id: hideId, putBackAt: null }, data: { openKey: null, putBackAt: new Date(), putBackById: actor.id, putBackReason: reason },
        });
        if (count !== 1) refuse(409, 'ALREADY_BACK', 'This is back already.');
        await k.putBack(tx, idFor(k, row.targetId), row);
        await audit(tx, {
            actorId: actor.id, actorName: actor.username, ipAddress, action: 'PUT_CONTENT_BACK', targetType: row.targetType, targetId: row.targetId,
            metadata: { hideId, reportId: row.reportId, reason, targetUserId: row.targetUserId },
        }, { throwOnError: true });
        return { kind: k, hide: row };
    });
    await refreshShop(kind, { prisma, refreshPage }, idFor(kind, hide.targetId));
    await quietly('telling the person', () => tellPerson(notifications, hide.targetUserId, {
        title: `Your ${kind.what} is back`, body: 'We looked again and put it back. We are sorry for the trouble.',
    }));
    return { hideId, back: true };
}

const BY = { id: true, username: true, displayName: true };

/** `hidden` for each report: the hiding that is in force on the same thing, or null. */
async function withHidden(prisma, reports) {
    if (reports.length === 0) return reports;
    const open = await prisma.contentHide.findMany({
        where: { openKey: { in: [...new Set(reports.map(keyOf))] } },
        select: { id: true, openKey: true, reason: true, hiddenAt: true, hiddenBy: { select: BY } },
    });
    const byKey = new Map(open.map(({ openKey, ...h }) => [openKey, h]));
    return reports.map((r) => ({ ...r, hidden: byKey.get(keyOf(r)) || null }));
}

/** What to know before deciding: how often this person and this thing were reported, and what was done. */
async function historyOf(prisma, report) {
    const person = report.targetUser?.id ?? null;
    const [sameThing, aboutPerson, actedOn, hides] = await Promise.all([
        prisma.contentReport.count({ where: { targetType: report.targetType, targetId: report.targetId } }),
        person === null ? 0 : prisma.contentReport.count({ where: { targetUserId: person } }),
        person === null ? 0 : prisma.contentReport.count({ where: { targetUserId: person, status: 'ACTIONED' } }),
        prisma.contentHide.findMany({
            where: person === null ? { targetType: report.targetType, targetId: report.targetId } : { targetUserId: person },
            orderBy: { hiddenAt: 'desc' }, take: 10,
            select: { id: true, targetType: true, reason: true, hiddenAt: true, putBackAt: true, hiddenBy: { select: BY } },
        }),
    ]);
    return { sameThing, aboutPerson, actedOn, hides };
}

module.exports = { ACTIONS, BANS: Object.keys(BANS), hideReported, putBack, withHidden, historyOf };
