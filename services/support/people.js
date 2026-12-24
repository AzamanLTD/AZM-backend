// services/support/people.js — who has the support right and when they work.
//
// The right is a SupportAgent row and opens the support desk only. It is not an
// admin role and not the Dev badge. Giving it, removing it and changing the
// timetable are for admins with the right to change roles
// (routes/adminRoutes.js), and each is recorded.
'use strict';

const { audit } = require('../../utils/audit');
const { ACTIVE_ACCOUNT } = require('../teamBadgeService');
const { accountFor } = require('../azamanTeamService');
const { OWED, SupportError, invalid } = require('./rules');
const { DAY_MINUTES, isOn, switchOf, switchTo, onUntil, nextOnAt } = require('./shifts');
const { deskCounts } = require('./desk');
const { handOutSoon } = require('./routing');

const MAX_INT = 2147483647;
const MAX_SHIFTS = 50;
const SHIFT = { id: true, day: true, startMinute: true, endMinute: true };
const SHIFTS = { select: SHIFT, orderBy: [{ day: 'asc' }, { startMinute: 'asc' }, { endMinute: 'asc' }] };
const AGENT = {
    userId: true, givenAt: true, switchedOn: true, switchedUntil: true, shifts: SHIFTS,
    user: { select: { id: true, azamanId: true, username: true, displayName: true, profilePictureUrl: true, isDeleted: true, banStatus: true } },
    givenBy: { select: { id: true, username: true, displayName: true } },
};

const noRight = () => new SupportError(404, 'NOT_A_SUPPORT_PERSON', 'This person does not have the support right.');

function userIdOf(value) {
    const id = Number(value);
    if (!Number.isInteger(id) || id <= 0 || id > MAX_INT) throw invalid('INVALID_USER', 'Choose a person from the list.');
    return id;
}

/** Whether they are on, until when, and otherwise when next. */
const presence = (agent, now) => {
    const on = isOn(agent, now);
    return {
        on,
        byHand: switchOf(agent, now) !== null,
        onUntil: onUntil(agent, now),
        nextOnAt: on ? null : nextOnAt([agent], now),
    };
};

function show(agent, now, unanswered = 0) {
    const { isDeleted, banStatus, ...user } = agent.user;
    const active = !isDeleted && banStatus === ACTIVE_ACCOUNT.banStatus;
    return {
        user, givenAt: agent.givenAt, givenBy: agent.givenBy, shifts: agent.shifts, unanswered,
        // A suspended account cannot work, whatever the timetable says.
        active,
        ...(active ? presence(agent, now) : { on: false, byHand: false, onUntil: null, nextOnAt: null }),
    };
}

async function listPeople(prisma, { now = new Date() } = {}) {
    const [agents, held] = await Promise.all([
        prisma.supportAgent.findMany({ select: AGENT, orderBy: [{ givenAt: 'asc' }, { userId: 'asc' }] }),
        prisma.supportConversation.groupBy({
            by: ['assignedToId'], where: { status: { in: OWED }, assignedToId: { not: null } }, _count: { _all: true },
        }),
    ]);
    const unanswered = new Map(held.map((row) => [row.assignedToId, row._count._all]));
    return agents.map((agent) => show(agent, now, unanswered.get(agent.userId)));
}

/** The desk's own header: am I on, and what is waiting. */
async function deskOf(prisma, me, { now = new Date() } = {}) {
    const [agent, counts] = await Promise.all([
        prisma.supportAgent.findUnique({ where: { userId: me }, select: AGENT }), deskCounts(prisma, me),
    ]);
    return { userId: me, counts, agent: agent ? show(agent, now, counts.mine) : null };
}

/** The person's own "I am on now" and "I am off now". */
async function setOn(prisma, me, on, { now = new Date(), notificationService } = {}) {
    if (typeof on !== 'boolean') throw invalid('INVALID_SWITCH', 'on must be true or false.');
    await prisma.$transaction(async (tx) => {
        const agent = await tx.supportAgent.findUnique({ where: { userId: me }, select: { shifts: { select: SHIFT } } });
        if (!agent) throw new SupportError(409, 'NOT_A_SUPPORT_PERSON', 'Only support people have a switch. An admin can add you to them.');
        await tx.supportAgent.update({ where: { userId: me }, data: switchTo(on, agent.shifts, now) });
    });
    await handOutSoon(prisma, { now, notificationService });
    return deskOf(prisma, me, { now });
}

const record = (tx, { actor, ipAddress }, action, userId, metadata) => audit(tx, {
    actorId: actor.id, actorName: actor.username, action, targetType: 'USER', targetId: String(userId), ipAddress, metadata,
}, { throwOnError: true });

/** Who would get the right, so the admin can check before giving it. */
async function findPerson(prisma, by) {
    const person = await accountFor(prisma, by);
    const held = await prisma.supportAgent.findUnique({ where: { userId: person.id }, select: { userId: true } });
    return { person, hasSupportRight: Boolean(held) };
}

const readOne = async (prisma, userId, now) => {
    const agent = await prisma.supportAgent.findUnique({ where: { userId }, select: AGENT });
    if (!agent) throw noRight();
    const { mine } = await deskCounts(prisma, userId);
    return show(agent, now, mine);
};

/** Giving it again answers with the first one and records nothing. */
async function giveRight(prisma, by, { actor, ipAddress, now = new Date(), notificationService }) {
    const person = await accountFor(prisma, by);
    const given = await prisma.$transaction(async (tx) => {
        const { count } = await tx.supportAgent.createMany({
            data: [{ userId: person.id, givenById: actor.id, givenAt: now }], skipDuplicates: true,
        });
        if (count === 0) return false;
        await record(tx, { actor, ipAddress }, 'GIVE_SUPPORT_RIGHT', person.id, { username: person.username, azamanId: person.azamanId });
        return true;
    });
    if (given) await handOutSoon(prisma, { now, notificationService });
    return { person: await readOne(prisma, person.id, now), given };
}

/** Takes the right, the shifts and, in the next round, their conversations. */
async function removeRight(prisma, userId, { actor, ipAddress, now = new Date(), notificationService }) {
    const id = userIdOf(userId);
    const removed = await prisma.$transaction(async (tx) => {
        const { count } = await tx.supportAgent.deleteMany({ where: { userId: id } });
        if (count === 0) return false;
        const person = await tx.user.findUnique({ where: { id }, select: { username: true, azamanId: true } });
        await record(tx, { actor, ipAddress }, 'REMOVE_SUPPORT_RIGHT', id, { username: person?.username ?? null, azamanId: person?.azamanId ?? null });
        return true;
    });
    if (removed) await handOutSoon(prisma, { now, notificationService });
    return removed;
}

function shiftOf(body) {
    const whole = (value, max) => Number.isInteger(value) && value >= 0 && value <= max;
    const { day, startMinute } = body || {};
    // Midnight at the end of the day may be written either way.
    const endMinute = body?.endMinute === DAY_MINUTES ? 0 : body?.endMinute;
    if (!whole(day, 6) || !whole(startMinute, DAY_MINUTES - 1) || !whole(endMinute, DAY_MINUTES - 1)) {
        throw invalid('INVALID_SHIFT', 'Choose a day, a start and an end.');
    }
    if (startMinute === endMinute) throw invalid('INVALID_SHIFT', 'A shift must end at a different time than it starts.');
    return { day, startMinute, endMinute };
}

/** Adding the same shift again changes and records nothing. */
async function addShift(prisma, userId, body, { actor, ipAddress, now = new Date(), notificationService }) {
    const id = userIdOf(userId);
    const shift = shiftOf(body);
    const added = await prisma.$transaction(async (tx) => {
        // Holds the row, so the right cannot be removed and the count cannot change meanwhile.
        const held = await tx.$queryRaw`SELECT "userId" FROM "SupportAgent" WHERE "userId" = ${id} FOR UPDATE`;
        if (held.length === 0) throw noRight();
        const same = await tx.supportShift.count({ where: { userId: id, ...shift } });
        if (same) return false;
        if (await tx.supportShift.count({ where: { userId: id } }) >= MAX_SHIFTS) {
            throw new SupportError(409, 'TOO_MANY_SHIFTS', `One person can have at most ${MAX_SHIFTS} shifts a week.`);
        }
        await tx.supportShift.create({ data: { userId: id, ...shift } });
        await record(tx, { actor, ipAddress }, 'ADD_SUPPORT_SHIFT', id, shift);
        return true;
    });
    if (added) await handOutSoon(prisma, { now, notificationService });
    return { person: await readOne(prisma, id, now), added };
}

/** Removing a shift that is not there changes and records nothing. */
async function removeShift(prisma, userId, shiftId, { actor, ipAddress, now = new Date(), notificationService }) {
    const id = userIdOf(userId);
    const removed = await prisma.$transaction(async (tx) => {
        const shift = await tx.supportShift.findFirst({ where: { id: String(shiftId), userId: id }, select: SHIFT });
        if (!shift) return false;
        const { count } = await tx.supportShift.deleteMany({ where: { id: shift.id } });
        if (count === 0) return false;
        const { id: _, ...times } = shift;
        await record(tx, { actor, ipAddress }, 'REMOVE_SUPPORT_SHIFT', id, times);
        return true;
    });
    if (removed) await handOutSoon(prisma, { now, notificationService });
    return { person: await readOne(prisma, id, now), removed };
}

module.exports = { listPeople, deskOf, setOn, findPerson, giveRight, removeRight, addShift, removeShift };
