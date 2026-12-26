// services/contentReportService.js
// =============================================================================
// Reports of people, messages, groups, stories, businesses, products and reviews
// (2026-12-24).
//
//   - A person can report only what they can see. Anything else, including a
//     thing that does not exist, reads as not found, so an id cannot be probed.
//   - One person has one unfinished report of one thing (ContentReport.openKey
//     is unique). Reporting it again answers with that report.
//   - What the reporter saw is kept with the report: a story expires and a
//     message can be deleted before staff look.
//   - Staff decide a report through review(), which writes the change and its
//     audit row together or not at all.
//
// Nobody is told that they were reported.
// =============================================================================
'use strict';

const { audit } = require('../utils/audit');
const { encodeCursor, decodeCursor } = require('./paymentRequestService');
const { blockedByMe } = require('./userBlockService');
const { meantFor } = require('./storyAudience');

const REASONS = ['SPAM', 'SCAM', 'HARASSMENT', 'HATE', 'NUDITY', 'VIOLENCE', 'CHILD_SAFETY', 'IMPERSONATION', 'OTHER'];
const STATUSES = ['OPEN', 'REVIEWING', 'ACTIONED', 'DISMISSED'];
const UNFINISHED = ['OPEN', 'REVIEWING'];
const MAX_DETAILS = 500;
const MAX_NOTE = 1000;
const PAGE = 50;
const MAX_INT = 2147483647;

class ContentReportError extends Error {
    constructor(status, code, message) {
        super(message);
        this.name = 'ContentReportError';
        this.status = status;
        this.statusCode = status;
        this.code = code;
    }
}

const invalid = (code, message) => new ContentReportError(400, code, message);
const hidden = () => new ContentReportError(404, 'TARGET_NOT_FOUND', 'This is no longer available.');

const PERSON = { id: true, username: true, displayName: true, profilePictureUrl: true };

const gone = (row) => Boolean(row.deletedAt || row.hiddenAt) || (row.expiresAt && row.expiresAt <= new Date());

/** Only the values that are set, so the kept copy holds no empty fields. */
const kept = (fields) => Object.fromEntries(Object.entries(fields)
    .filter(([, v]) => v !== null && v !== undefined)
    .map(([k, v]) => [k, v instanceof Date ? v.toISOString() : v]));

const messageCopy = (row, type) => kept({
    type, text: row.content, mediaUrl: row.mediaUrl, mediaType: row.mediaType,
    stickerAssetPath: row.stickerAssetPath, sentAt: row.createdAt, editedAt: row.editedAt,
});

const activeMember = (prisma, groupId, userId) => prisma.groupMember.findFirst({
    where: { groupId, userId, removedAt: null }, select: { id: true },
});

// Each resolver answers what the reporter can see: the id the report is kept
// under, the person behind it and a copy of it. null means "not visible".
const TARGETS = {
    // Someone who blocked the reporter can still be reported by them.
    USER: async (prisma, me, id) => {
        const person = await prisma.user.findUnique({ where: { id }, select: { ...PERSON, bio: true, isDeleted: true } });
        if (!person || person.isDeleted) return null;
        const { id: targetUserId, isDeleted, ...profile } = person;
        return { targetUserId, snapshot: kept(profile) };
    },

    DIRECT_MESSAGE: async (prisma, me, id) => {
        const row = await prisma.directMessage.findUnique({ where: { id } });
        if (!row || gone(row) || (row.senderId !== me && row.receiverId !== me)) return null;
        return { targetUserId: row.senderId, snapshot: { ...messageCopy(row, row.messageType), friendshipId: row.friendshipId } };
    },

    GROUP_MESSAGE: async (prisma, me, id) => {
        const row = await prisma.groupMessage.findUnique({ where: { id } });
        if (!row || gone(row) || !(await activeMember(prisma, row.groupId, me))) return null;
        return { targetUserId: row.senderId, snapshot: { ...messageCopy(row, row.type), groupId: row.groupId } };
    },

    // A member may report a group they started themselves: others write in it.
    GROUP: async (prisma, me, id) => {
        const group = await prisma.groupChat.findUnique({
            where: { id }, select: { name: true, description: true, avatarUrl: true, createdById: true },
        });
        if (!group || !(await activeMember(prisma, id, me))) return null;
        const { createdById, ...about } = group;
        return { targetUserId: createdById === me ? null : createdById, snapshot: kept(about) };
    },

    // A personal story is for the author's friends. The reporter's own block
    // does not stop them reporting what they saw; the author's block hides it.
    STORY: async (prisma, me, id) => {
        const story = await prisma.story.findUnique({ where: { id } });
        if (!story || story.businessProfileId || gone(story)) return null;
        if (story.userId !== me) {
            const friends = await prisma.friendship.findFirst({
                where: {
                    status: 'ACCEPTED',
                    OR: [{ requesterId: me, addresseeId: story.userId }, { requesterId: story.userId, addresseeId: me }],
                },
                select: { id: true },
            });
            if (!friends || (await blockedByMe(prisma, story.userId, [me])).size > 0) return null;
            if ((await meantFor(prisma, me, [story])).length === 0) return null;
        }
        return { targetUserId: story.userId, snapshot: storyCopy(story) };
    },

    BUSINESS_STORY: async (prisma, me, id) => {
        const story = await prisma.story.findUnique({ where: { id } });
        if (!story || !story.businessProfileId || gone(story)) return null;
        const business = await openBusiness(prisma, { id: story.businessProfileId });
        if (!business) return null;
        return {
            targetUserId: story.userId,
            snapshot: { ...storyCopy(story), businessProfileId: business.id, businessName: business.businessName },
        };
    },

    // By its id or by the BIZ- number the app shows; kept under the id.
    BUSINESS: async (prisma, me, id) => {
        const business = await openBusiness(prisma, { OR: [{ id }, { bizId: id }] });
        if (!business) return null;
        const { id: targetId, userId, isSuspended, ...about } = business;
        return { targetId, targetUserId: userId, snapshot: kept(about) };
    },

    REVIEW: async (prisma, me, id) => {
        const review = await prisma.businessReview.findUnique({ where: { id } });
        if (!review || review.hiddenAt) return null;
        const business = await openBusiness(prisma, { id: review.businessProfileId });
        if (!business) return null;
        return {
            targetUserId: review.reviewerId,
            snapshot: kept({
                text: review.comment, rating: review.rating, photoUrls: review.photoUrls, writtenAt: review.createdAt,
                businessProfileId: business.id, businessName: business.businessName,
            }),
        };
    },

    PRODUCT: async (prisma, me, id) => {
        const product = await prisma.businessProduct.findUnique({
            where: { id }, select: { name: true, description: true, imageUrls: true, businessProfileId: true, isActive: true },
        });
        if (!product || !product.isActive) return null;
        const business = await openBusiness(prisma, { id: product.businessProfileId });
        if (!business) return null;
        return {
            targetUserId: business.userId,
            snapshot: kept({
                name: product.name, text: product.description, photoUrls: product.imageUrls,
                businessProfileId: business.id, businessName: business.businessName,
            }),
        };
    },
};

const storyCopy = (story) => kept({ text: story.caption, mediaUrl: story.mediaUrl, postedAt: story.createdAt });

/** A business anyone can open; a suspended one is closed to the public. */
async function openBusiness(prisma, where) {
    const business = await prisma.businessProfile.findFirst({
        where, select: { id: true, bizId: true, userId: true, businessName: true, description: true, logoUrl: true, isSuspended: true },
    });
    return business && !business.isSuspended ? business : null;
}

const NUMBERED = new Set(['USER', 'STORY', 'BUSINESS_STORY']);

function targetIdOf(targetType, value) {
    const text = typeof value === 'number' ? String(value) : value;
    const bad = invalid('INVALID_TARGET', 'Choose what to report.');
    if (typeof text !== 'string' || !text.trim() || text.length > 100 || text.includes('\0')) throw bad;
    if (!NUMBERED.has(targetType)) return text.trim();
    const id = Number(text);
    if (!/^\s*\d+\s*$/.test(text) || id < 1 || id > MAX_INT) throw bad;
    return id;
}

function textOf(value, max, code, message) {
    if (value === undefined || value === null) return null;
    if (typeof value !== 'string') throw invalid(code, message);
    // PostgreSQL cannot store a NUL character.
    const text = value.replace(/\0/g, '').trim();
    if (text.length > max) throw invalid(code, message);
    return text || null;
}

const summary = (row) => ({ id: row.id, status: row.status });

/** Returns { report: { id, status }, created }. */
async function createReport(prisma, reporterId, input) {
    const { targetType, reason } = input || {};
    if (typeof targetType !== 'string' || !Object.hasOwn(TARGETS, targetType)) {
        throw invalid('INVALID_TARGET', 'Choose what to report.');
    }
    if (!REASONS.includes(reason)) throw invalid('INVALID_REASON', 'Choose a reason for the report.');
    const details = textOf(input.details, MAX_DETAILS, 'INVALID_DETAILS', `Details can be at most ${MAX_DETAILS} characters.`);
    const id = targetIdOf(targetType, input.targetId);

    const seen = await TARGETS[targetType](prisma, reporterId, id);
    if (!seen) throw hidden();
    if (seen.targetUserId === reporterId) throw invalid('CANNOT_REPORT_SELF', 'You cannot report yourself.');

    const targetId = String(seen.targetId ?? id);
    const openKey = `${reporterId}:${targetType}:${targetId}`;
    const unfinished = () => prisma.contentReport.findUnique({ where: { openKey }, select: { id: true, status: true } });

    const earlier = await unfinished();
    if (earlier) return { report: summary(earlier), created: false };
    const data = {
        reporterId, targetType, targetId, targetUserId: seen.targetUserId ?? null, reason, details,
        snapshot: seen.snapshot, openKey,
    };
    // Two requests can both get here. The second one's insert is refused by the
    // unique key and it answers with the first one's report. If staff finished
    // that report in between, this is a new one.
    for (let attempt = 0; ; attempt += 1) {
        try {
            const row = await prisma.contentReport.create({ data, select: { id: true, status: true } });
            return { report: summary(row), created: true };
        } catch (err) {
            if (!err || err.code !== 'P2002') throw err;
            const winner = await unfinished();
            if (winner) return { report: summary(winner), created: false };
            if (attempt > 0) throw err;
        }
    }
}

const FOR_STAFF = {
    id: true, targetType: true, targetId: true, reason: true, details: true, snapshot: true, status: true,
    note: true, reviewedAt: true, createdAt: true, updatedAt: true,
    reporter: { select: PERSON }, targetUser: { select: PERSON }, reviewedBy: { select: PERSON },
};

/** Newest first. An erased reporter reads as null. */
async function listReports(prisma, { status, cursor } = {}) {
    if (status !== undefined && !STATUSES.includes(status)) throw invalid('INVALID_STATUS', `status must be one of ${STATUSES.join(', ')}.`);
    const after = cursor === undefined || cursor === '' ? null : decodeCursor(cursor);
    if (cursor && !after) throw invalid('INVALID_CURSOR', 'This page link is not valid. Start from the first page.');
    const rows = await prisma.contentReport.findMany({
        where: {
            ...(status ? { status } : {}),
            ...(after ? { OR: [{ createdAt: { lt: after.createdAt } }, { createdAt: after.createdAt, id: { lt: after.id } }] } : {}),
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: PAGE + 1,
        select: FOR_STAFF,
    });
    const reports = rows.slice(0, PAGE);
    const last = reports[reports.length - 1];
    return { reports, nextCursor: rows.length > PAGE ? encodeCursor(last.createdAt, last.id) : null };
}

/** A staff decision. A note left out stays as it was; an empty one is cleared. */
async function reviewReport(prisma, { reportId, actor, ipAddress, status, note }) {
    if (!STATUSES.includes(status)) throw invalid('INVALID_STATUS', `status must be one of ${STATUSES.join(', ')}.`);
    const text = textOf(note, MAX_NOTE, 'INVALID_NOTE', `A note can be at most ${MAX_NOTE} characters.`);
    const conflict = (message) => new ContentReportError(409, 'REPORT_CHANGED', message);
    try {
        return await prisma.$transaction(async (tx) => {
            const before = await tx.contentReport.findUnique({ where: { id: reportId } });
            if (!before) throw new ContentReportError(404, 'REPORT_NOT_FOUND', 'Report not found.');
            // A report whose reporter was erased has nobody to answer again.
            const openKey = UNFINISHED.includes(status) && before.reporterId
                ? `${before.reporterId}:${before.targetType}:${before.targetId}` : null;
            const { count } = await tx.contentReport.updateMany({
                where: { id: reportId, status: before.status },
                data: {
                    status, openKey, reviewedById: actor.id, reviewedAt: new Date(),
                    ...(note === undefined ? {} : { note: text }),
                },
            });
            if (count !== 1) throw conflict('Someone else changed this report. Refresh and try again.');
            await audit(tx, {
                actorId: actor.id, actorName: actor.username, action: 'REVIEW_CONTENT_REPORT',
                targetType: 'CONTENT_REPORT', targetId: reportId, ipAddress,
                metadata: {
                    previousStatus: before.status, newStatus: status, noteChanged: note !== undefined && text !== before.note,
                    reportedType: before.targetType, reportedId: before.targetId,
                },
            }, { throwOnError: true });
            return tx.contentReport.findUnique({ where: { id: reportId }, select: FOR_STAFF });
        });
    } catch (err) {
        // Reopening it would leave the person with two unfinished reports.
        if (err && err.code === 'P2002') throw conflict('This person has a newer open report of the same thing.');
        throw err;
    }
}

/** One report, with what staff see in the list. */
async function readReport(prisma, id) {
    const report = await prisma.contentReport.findUnique({ where: { id }, select: FOR_STAFF });
    if (!report) throw new ContentReportError(404, 'REPORT_NOT_FOUND', 'Report not found.');
    return report;
}

module.exports = { ContentReportError, readReport, TARGET_TYPES: Object.keys(TARGETS), REASONS, STATUSES, createReport, listReports, reviewReport };
