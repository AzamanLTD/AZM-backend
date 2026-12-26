// services/marketplace/shopNews.js
// =============================================================================
// A shop's word to the people who follow it.
//
// It lands in each follower's notices, and by push when their own choices let
// "news" through. A follower can stop one shop's news and still follow it
// (BusinessFollower.newsOff). The shop's name is always in the title, so no
// shop can speak as somebody else.
//
// The record of what was sent and the notices are written together under a lock
// on the business: three a week holds, and the number the shop is told is the
// number of notices that are really there.
// =============================================================================
'use strict';

const logger = require('../../src/config/logger');
const { audit } = require('../../utils/audit');

const ACTION = 'FOLLOWERS_BROADCAST';
const PER_WEEK = 3;
const TITLE_MAX = 120;
const MESSAGE_MAX = 1000;
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const SAME_MS = 10 * 60 * 1000;
const PUSH_BODY_MAX = 240;
const AT_ONCE = 20;
const ROWS_AT_ONCE = 1000;

const recordsOf = (businessProfileId) => ({ action: ACTION, targetType: 'BUSINESS', targetId: String(businessProfileId) });
const refusal = (status, message) => Object.assign(new Error(message), { statusCode: status });

/** The news of the last seven days, the oldest first. */
const sentThisWeek = (client, businessProfileId, now) => client.auditLog.findMany({
    where: { ...recordsOf(businessProfileId), createdAt: { gte: new Date(now.getTime() - WEEK_MS) } },
    orderBy: { createdAt: 'asc' },
    select: { createdAt: true, metadata: true },
});

/** The message as it will go out, or a refusal. */
function readNews(body) {
    const { message, title } = body || {};
    if (typeof message !== 'string' || !message.trim()) throw refusal(400, 'Message required');
    if (message.length > MESSAGE_MAX) throw refusal(400, `Message is too long (at most ${MESSAGE_MAX} characters).`);
    if (title != null && (typeof title !== 'string' || title.length > TITLE_MAX)) {
        throw refusal(400, `Title must be text of at most ${TITLE_MAX} characters.`);
    }
    return { message: message.trim(), title: (title || '').trim() || null };
}

/** Followers who want it: not those who stopped it, closed their account, or blocked the owner. */
async function readersOf(tx, business) {
    const followers = await tx.businessFollower.findMany({
        where: { businessProfileId: business.id, newsOff: false, customer: { isDeleted: false } },
        select: { customerId: true },
    });
    const blocked = await tx.userBlock.findMany({ where: { blockedId: business.userId }, select: { blockerId: true } });
    const away = new Set(blocked.map((b) => b.blockerId));
    return followers.map((f) => f.customerId).filter((id) => !away.has(id));
}

/**
 * Writes the news. Resolves the notices that were stored, with `sentTo`, how
 * many people have it; `announceNews` tells them afterwards.
 */
async function storeNews(prisma, { businessProfileId, body, actor, ipAddress, now = new Date() }) {
    const { message, title } = readNews(body);
    return prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT id FROM "BusinessProfile" WHERE "id" = ${businessProfileId} FOR UPDATE`;
        const business = await tx.businessProfile.findUnique({
            where: { id: businessProfileId },
            select: { id: true, userId: true, businessName: true, isSuspended: true, isPausedByOwner: true },
        });
        if (!business || business.isSuspended) throw refusal(409, 'This business cannot send news now.');
        if (business.isPausedByOwner) throw refusal(409, 'Your store is paused. Open it before you send news.');
        const sent = await sentThisWeek(tx, businessProfileId, now);
        // A lost answer or a second tap sends the same words again: they are out already.
        const same = sent.find((row) => now.getTime() - row.createdAt.getTime() < SAME_MS
            && row.metadata?.message === message && (row.metadata?.title ?? null) === title);
        if (same) return Object.assign([], { sentTo: same.metadata?.recipientCount || 0 });
        if (sent.length >= PER_WEEK) throw refusal(429, `Broadcast limit reached (${PER_WEEK} per week). Try again later.`);

        const readers = await readersOf(tx, business);
        await audit(tx, {
            actorId: actor?.id || null,
            actorName: actor?.username || null,
            ...recordsOf(businessProfileId),
            metadata: { businessProfileId, title, message, recipientCount: readers.length },
            ipAddress,
        }, { throwOnError: true });

        const said = title ? `${business.businessName}: ${title}` : `News from ${business.businessName}`;
        const notices = [];
        for (let i = 0; i < readers.length; i += ROWS_AT_ONCE) {
            notices.push(...await tx.notification.createManyAndReturn({
                data: readers.slice(i, i + ROWS_AT_ONCE).map((userId) => ({
                    userId,
                    title: said,
                    body: message,
                    category: 'STOREFRONT',
                    // OPEN_MARKETPLACE with a shop opens that shop in every version of the app.
                    actionPayload: { type: 'STORE_NEWS', action: 'OPEN_MARKETPLACE', route: `/storefront/${businessProfileId}`, businessProfileId },
                })),
            }));
        }
        return Object.assign(notices, { sentTo: notices.length });
    }, { timeout: 30000 });
}

/** Live to an open app, by push to a closed one. One failure stops nobody else. */
async function announceNews(notifier, notices) {
    for (let i = 0; i < notices.length; i += AT_ONCE) {
        await Promise.all(notices.slice(i, i + AT_ONCE).map((notice) => notifier
            .announce(notice.body.length > PUSH_BODY_MAX ? { ...notice, pushBody: `${notice.body.slice(0, PUSH_BODY_MAX - 1).trimEnd()}…` } : notice)
            .catch((err) => logger.warn({ err: err && err.message, noticeId: notice.id }, '[shopNews] not announced'))));
    }
}

/** What was sent, newest first. */
async function newsHistory(prisma, { businessProfileId, page, limit, now = new Date() }) {
    const take = Math.min(Math.max(parseInt(limit, 10) || 20, 1), 100);
    const at = Math.max(parseInt(page, 10) || 1, 1);
    const where = recordsOf(businessProfileId);
    const [rows, total, week] = await Promise.all([
        prisma.auditLog.findMany({ where, orderBy: { createdAt: 'desc' }, skip: (at - 1) * take, take, select: { id: true, metadata: true, createdAt: true } }),
        prisma.auditLog.count({ where }),
        sentThisWeek(prisma, businessProfileId, now),
    ]);
    const left = Math.max(PER_WEEK - week.length, 0);
    return {
        broadcasts: rows.map((row) => ({
            id: row.id,
            title: row.metadata?.title ?? null,
            message: row.metadata?.message ?? '',
            recipientCount: row.metadata?.recipientCount || 0,
            sentAt: row.createdAt,
        })),
        total,
        page: at,
        totalPages: Math.ceil(total / take),
        perWeek: PER_WEEK,
        leftThisWeek: left,
        // When none is left: the moment the oldest of this week stops counting.
        nextAt: left ? null : new Date(week[week.length - PER_WEEK].createdAt.getTime() + WEEK_MS),
    };
}

/** Stops or starts one shop's news for somebody who follows it. */
async function wantNews(prisma, { customerId, businessProfileId, wanted }) {
    if (typeof wanted !== 'boolean') throw refusal(400, 'Say whether you want its news.');
    const { count } = await prisma.businessFollower.updateMany({ where: { customerId, businessProfileId }, data: { newsOff: !wanted } });
    if (!count) throw refusal(404, 'You do not follow this shop.');
    return { news: wanted };
}

module.exports = { PER_WEEK, storeNews, announceNews, newsHistory, wantNews };
