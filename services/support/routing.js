// services/support/routing.js — gives waiting conversations to who is on.
//
// Each goes to the person on shift with the fewest unanswered ones, the longest
// waiting first. Nobody is given their own. With nobody on, conversations stay
// in the queue until someone is.
//
// When someone's time on ends, what they have not answered goes back to the
// queue; what they are answering stays theirs until they hand it over.
//
// One database lock covers a whole round, so two servers never give one
// conversation to two people. A round runs after anything that could change
// the result, and every minute (src/workers/index.js) because shifts start and
// end by the clock.
'use strict';

const logger = require('../../src/config/logger');
const { ACTIVE_ACCOUNT } = require('../teamBadgeService');
const { OWED } = require('./rules');
const { isOn, nextOnAt } = require('./shifts');
const { tellStaff } = require('./notices');

const LOCK = 'support-desk';
const ROUND = 500; // the rest wait for the next minute

const IN_QUEUE = { assignedToId: null, assignedAt: null, answeredAt: null, keepWhileOff: false };

/** Everyone with the support right on an active account, with their shifts. */
const activeAgents = (db) => db.supportAgent.findMany({
    where: { user: ACTIVE_ACCOUNT },
    select: {
        userId: true, switchedOn: true, switchedUntil: true,
        shifts: { select: { day: true, startMinute: true, endMinute: true } },
    },
});

/** What people who write are told: is anyone on, and if not, when is someone. */
async function deskHours(prisma, now) {
    const agents = await activeAgents(prisma);
    const someoneOn = agents.some((agent) => isOn(agent, now));
    return { someoneOn, nextOnAt: someoneOn ? null : nextOnAt(agents, now) };
}

async function takeBack(tx, agents, now) {
    const onNow = agents.filter((agent) => isOn(agent, now)).map((agent) => agent.userId);
    // Handed over while off: from the moment they are on, it is like any other.
    await tx.supportConversation.updateMany({
        where: { keepWhileOff: true, assignedToId: { in: onNow } }, data: { keepWhileOff: false },
    });
    // Unanswered, with someone who is no longer on.
    await tx.supportConversation.updateMany({
        where: {
            status: { in: OWED }, answeredAt: null, keepWhileOff: false,
            AND: [{ assignedToId: { not: null } }, { assignedToId: { notIn: onNow } }],
        },
        data: IN_QUEUE,
    });
    // With someone who can no longer work at the desk at all.
    await tx.supportConversation.updateMany({
        where: {
            status: { not: 'SOLVED' }, assignedToId: { not: null },
            assignedTo: { is: { NOT: { ...ACTIVE_ACCOUNT, OR: [{ role: 'ADMIN' }, { supportAgent: { isNot: null } }] } } },
        },
        data: IN_QUEUE,
    });
    return onNow;
}

async function giveOut(tx, onNow, now) {
    const given = new Map();
    if (onNow.length === 0) return given;
    const queue = await tx.supportConversation.findMany({
        where: { status: { in: OWED }, assignedToId: null },
        orderBy: [{ waitingSince: 'asc' }, { number: 'asc' }],
        take: ROUND,
        select: { id: true, userId: true },
    });
    if (queue.length === 0) return given;

    const [unanswered, last] = await Promise.all([
        tx.supportConversation.groupBy({
            by: ['assignedToId'], where: { status: { in: OWED }, assignedToId: { in: onNow } }, _count: { _all: true },
        }),
        tx.supportConversation.groupBy({
            by: ['assignedToId'], where: { assignedToId: { in: onNow } }, _max: { assignedAt: true },
        }),
    ]);
    const load = new Map(unanswered.map((row) => [row.assignedToId, row._count._all]));
    const lastGiven = new Map(last.map((row) => [row.assignedToId, row._max.assignedAt?.getTime() ?? 0]));
    const people = onNow.map((id) => ({ id, load: load.get(id) || 0, last: lastGiven.get(id) || 0 }));

    for (const conversation of queue) {
        const next = people
            .filter((person) => person.id !== conversation.userId)
            .sort((a, b) => a.load - b.load || a.last - b.last || a.id - b.id)[0];
        if (!next) continue;
        // Someone may have taken or solved it by hand since the queue was read.
        const { count } = await tx.supportConversation.updateMany({
            where: { id: conversation.id, assignedToId: null, status: { in: OWED } },
            data: { ...IN_QUEUE, assignedToId: next.id, assignedAt: now },
        });
        if (count === 0) continue;
        next.load += 1;
        next.last = now.getTime();
        given.set(next.id, (given.get(next.id) || 0) + 1);
    }
    return given;
}

/** One round. Returns how many conversations each person was given. */
async function handOut(prisma, { now = new Date(), notificationService = null } = {}) {
    const given = await prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${LOCK}))`;
        const onNow = await takeBack(tx, await activeAgents(tx), now);
        return giveOut(tx, onNow, now);
    }, { timeout: 30000, maxWait: 10000 });

    for (const [userId, count] of given) {
        await tellStaff(notificationService, userId, count === 1
            ? 'You were given a conversation.' : `You were given ${count} conversations.`);
    }
    return given;
}

/** For after a change that is already kept: a failed round waits for the next minute. */
async function handOutSoon(prisma, options) {
    try {
        await handOut(prisma, options);
    } catch (err) {
        logger.error({ err }, '[support] round failed; the next one will give these out');
    }
}

module.exports = { handOut, handOutSoon, deskHours, IN_QUEUE };
