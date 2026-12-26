// services/activity/read.js
// =============================================================================
// One person's activity, and the refused doors of everybody, for the admin
// portal. What is kept and what never is: services/activity/record.js.
// =============================================================================
'use strict';

const { Prisma } = require('@prisma/client');
const { KEEP_DAYS } = require('./record');

const PAGE = 50;
const HOUR = 60 * 60 * 1000;
const MAX_GROUPS = 100;
const bad = (message) => Object.assign(new Error(message), { status: 400, code: 'INVALID_REQUEST' });
const PERSON = { id: true, username: true, displayName: true, azamanId: true, banStatus: true };

const eventView = ({ id, userId: _whose, ...row }) => ({ id: String(id), ...row });

/** What the person made in the last 30 days, counted from the things themselves. */
async function madeBy(prisma, userId, since) {
    const mine = { createdAt: { gte: since } };
    const [messages, groupMessages, stories, friends, groups, orders, businesses, reports] = await Promise.all([
        prisma.directMessage.count({ where: { senderId: userId, ...mine } }),
        prisma.groupMessage.count({ where: { senderId: userId, ...mine } }),
        // A story leaves after a day, so this counts what is up now.
        prisma.story.count({ where: { userId, expiresAt: { gt: new Date() } } }),
        prisma.friendship.count({ where: { requesterId: userId, ...mine } }),
        prisma.groupChat.count({ where: { createdById: userId, ...mine } }),
        prisma.businessOrder.count({ where: { customerId: userId, ...mine } }),
        prisma.businessProfile.count({ where: { userId } }),
        prisma.contentReport.count({ where: { targetUserId: userId, ...mine } }),
    ]);
    return { messages: messages + groupMessages, storiesUp: stories, friendRequests: friends, groups, orders, businesses, timesReported: reports };
}

/**
 * @param {{ before?: string, only?: 'REFUSED' }} asked  `before` is the last id of the page before
 * @returns null when there is no such person
 */
async function activityOf(prisma, userId, { before, only } = {}) {
    if (!Number.isInteger(userId) || userId < 1) throw bad('Name a person by their number.');
    if (before !== undefined && !/^\d{1,18}$/.test(String(before))) throw bad('That page does not exist.');
    if (only !== undefined && only !== 'REFUSED') throw bad('Only refused doors can be asked for on their own.');
    const person = await prisma.user.findUnique({ where: { id: userId }, select: PERSON });
    if (!person) return null;
    const now = new Date();
    const rows = await prisma.accountEvent.findMany({
        where: { userId, ...(only ? { kind: only } : {}), ...(before ? { id: { lt: BigInt(before) } } : {}) },
        orderBy: { id: 'desc' }, take: PAGE + 1,
    });
    const page = {
        person, keepDays: KEEP_DAYS,
        events: rows.slice(0, PAGE).map(eventView),
        next: rows.length > PAGE ? String(rows[PAGE - 1].id) : null,
    };
    if (before) return page;
    const [signedInOn, made] = await Promise.all([
        prisma.refreshToken.findMany({
            where: { userId, revokedAt: null, expiresAt: { gt: now } },
            // Never the id: it opens the account.
            select: { userAgent: true, ipAddress: true, door: true, createdAt: true },
            orderBy: { createdAt: 'desc' }, take: 20,
        }),
        madeBy(prisma, userId, new Date(now.getTime() - KEEP_DAYS * 24 * HOUR)),
    ]);
    return { ...page, signedInOn: signedInOn.map((s) => ({ device: s.userAgent, address: s.ipAddress, door: s.door || 'APP', lastSeenAt: s.createdAt })), made };
}

/**
 * Who was refused, by where they came from and whose account they used, the
 * most refused first.
 */
async function refusedDoors(prisma, { hours = 24 } = {}) {
    const span = Number(hours);
    if (![1, 24, 168, 720].includes(span)) throw bad('Choose the last hour, day, week or month.');
    const since = new Date(Date.now() - span * HOUR);
    const groups = await prisma.$queryRaw(Prisma.sql`
        SELECT "address", "userId", SUM("times")::int AS "times", COUNT(DISTINCT "door")::int AS "doorCount",
               MIN("firstAt") AS "firstAt", MAX("at") AS "at", (array_agg("device" ORDER BY "at" DESC))[1] AS "device"
          FROM "AccountEvent" WHERE "kind" = 'REFUSED' AND "at" >= ${since}
         GROUP BY "address", "userId" ORDER BY "times" DESC, "at" DESC LIMIT ${MAX_GROUPS}`);
    if (groups.length === 0) return { hours: span, groups: [] };
    const [doors, people] = await Promise.all([
        prisma.accountEvent.groupBy({
            by: ['address', 'userId', 'door', 'status', 'code'], where: { kind: 'REFUSED', at: { gte: since }, address: { in: [...new Set(groups.map((g) => g.address).filter(Boolean))] } },
            _sum: { times: true }, orderBy: { _sum: { times: 'desc' } }, take: 2000,
        }),
        prisma.user.findMany({ where: { id: { in: [...new Set(groups.map((g) => g.userId).filter(Boolean))] } }, select: PERSON }),
    ]);
    const whose = new Map(people.map((p) => [p.id, p]));
    return {
        hours: span,
        groups: groups.map(({ userId, ...g }) => ({
            ...g, person: whose.get(userId) || null,
            doors: doors.filter((d) => d.address === g.address && d.userId === userId).slice(0, 30)
                .map((d) => ({ door: d.door, status: d.status, code: d.code, times: d._sum.times })),
        })),
    };
}

module.exports = { activityOf, refusedDoors };
