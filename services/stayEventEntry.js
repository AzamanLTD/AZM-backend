'use strict';

const { createHash, randomBytes } = require('node:crypto');
const { storyIdOf, StoryError } = require('./storyError');
const { utc } = require('./stayEventDates');
const { authoriseDoor } = require('./access/stayEventAccess');

const digest = value => createHash('sha256').update(value).digest('hex');
const venue = { category: 'HOSPITALITY', isSuspended: false };
const visible = { audience: null, hiddenAt: null };
const expired = () => new StoryError(409, 'ENTRY_INVALID', 'This code is invalid, expired or already used.');
const archive = { targetType: 'STAY_EVENT_ATTENDANCE', action: 'STAY_EVENT_ENDED' };

// The schedule and RSVP writers use the same lock. Admission opens only
// after both editing and withdrawal have closed, including for a moved event.
async function current(tx, req) {
    const id = storyIdOf(req.params.id);
    const { businessProfileId, expectedStartsAt } = req.body || {};
    const start = utc(expectedStartsAt);
    if (!start || typeof businessProfileId !== 'string' || !businessProfileId) {
        throw new StoryError(400, 'EVENT_FORMAT', 'Check the event and its start time.');
    }
    await tx.$queryRaw`SELECT id FROM "Story" WHERE id = ${id} AND "businessProfileId" = ${businessProfileId} FOR UPDATE`;
    const now = new Date();
    const event = await tx.story.findFirst({
        where: {
            id, ...visible, businessProfileId, businessProfile: venue,
            eventStartsAt: start, eventEndsAt: { gt: now }, expiresAt: { gt: now },
        },
        select: { eventEndsAt: true, expiresAt: true },
    });
    if (!event || start > now) {
        throw new StoryError(409, 'ENTRY_CLOSED', 'Check the event time. Entry is only open during the event.');
    }
    return {
        storyId: id, businessProfileId, now,
        end: Math.min(+event.eventEndsAt, +event.expiresAt),
        identity: { storyId: String(id), businessProfileId, eventStartsAt: start },
    };
}

async function issue(db, req) {
    const userId = req.user.id;
    if (!Number.isInteger(userId) || userId < 1 || req.adminBusinessScope) {
        throw new StoryError(403, 'ENTRY_GUEST', 'Sign in with the account that made the RSVP.');
    }
    return db.$transaction(async tx => {
        const { storyId, now, end, identity } = await current(tx, req);
        const pass = 'AZEVENT1.' + randomBytes(32).toString('base64url');
        const expiresAt = new Date(Math.min(+now + 120000, end));
        const updated = await tx.stayEventRsvp.updateMany({
            where: { storyId, userId, admittedAt: null },
            data: { entryDigest: digest(pass), entryExpiresAt: expiresAt },
        });
        if (!updated.count) {
            const own = await tx.stayEventRsvp.findUnique({
                where: { storyId_userId: { storyId, userId } }, select: { admittedAt: true },
            });
            if (own?.admittedAt) return { ...identity, admittedAt: own.admittedAt };
            throw new StoryError(403, 'ENTRY_GUEST', 'You need a confirmed RSVP for this event.');
        }
        return { ...identity, pass, issuedAt: now, expiresAt };
    }, { isolationLevel: 'ReadCommitted' });
}

async function admit(db, req) {
    const { pass, businessProfileId } = req.body || {};
    if (typeof pass !== 'string' || !/^AZEVENT1\.[A-Za-z0-9_-]{43}$/.test(pass)) throw expired();
    return db.$transaction(async tx => {
        const checkAt = await authoriseDoor(tx, req, businessProfileId, { write: true });
        const { storyId, now, identity } = await current(tx, req);
        checkAt?.(now);
        // The unique digest identifies one RSVP. No attendee ID is accepted
        // from the scanner or returned to the operator.
        const result = await tx.stayEventRsvp.updateMany({
            where: { storyId, entryDigest: digest(pass), entryExpiresAt: { gt: now }, admittedAt: null },
            data: { admittedAt: now, entryDigest: null, entryExpiresAt: null },
        });
        if (result.count !== 1) throw expired();
        await tx.auditLog.create({ data: {
            actorId: req.user.id, action: 'STAY_EVENT_ADMITTED', targetType: 'STAY_EVENT',
            targetId: String(storyId), metadata: { businessProfileId },
        } });
        return { ...identity, admittedAt: now };
    }, { isolationLevel: 'ReadCommitted' });
}

// Include the room in both live reports and final snapshots. The story ID
// still identifies the event when two rooms have identical schedules.
const fields = {
    id: true, businessProfileId: true, caption: true, eventLocation: true,
    eventStartsAt: true, eventEndsAt: true,
};

async function totals(tx, rows) {
    if (!rows.length) return [];
    const groups = await tx.stayEventRsvp.groupBy({
        by: ['storyId'], where: { storyId: { in: rows.map(r => r.id) } },
        _count: { _all: true, admittedAt: true },
    });
    const counts = new Map(groups.map(g => [g.storyId, g._count]));
    return rows.map(row => ({
        ...row,
        eventStartsAt: row.eventStartsAt.toISOString(), eventEndsAt: row.eventEndsAt.toISOString(),
        attending: counts.get(row.id)?._all ?? 0, admitted: counts.get(row.id)?.admittedAt ?? 0,
    }));
}

// The expiry job deletes the guest list with its poster. Keep one final
// aggregate, including events with no check-ins, in the same transaction.
async function expire(db, batch, over) {
    const { Prisma } = require('@prisma/client');
    const ids = batch.map(r => r.id);
    return db.$transaction(async tx => {
        await tx.$queryRaw`SELECT id FROM "Story" WHERE id IN (${Prisma.join(ids)}) ORDER BY id FOR UPDATE`;
        const where = { ...over, id: { in: ids } };
        const rows = await tx.story.findMany({
            where: {
                ...where, ...visible, businessProfileId: { not: null },
                eventStartsAt: { not: null }, eventEndsAt: { lte: over.expiresAt.lt },
            },
            select: fields,
        });
        const snapshots = await totals(tx, rows);
        if (snapshots.length) {
            await tx.auditLog.createMany({
                data: snapshots.map(metadata => ({ ...archive, targetId: metadata.businessProfileId, metadata })),
            });
        }
        return tx.story.deleteMany({ where });
    }, { isolationLevel: 'ReadCommitted' });
}

async function report(db, req) {
    const { businessProfileId } = req.query;
    return db.$transaction(async tx => {
        await authoriseDoor(tx, req, businessProfileId);
        const now = new Date();
        const rows = await tx.story.findMany({
            where: {
                ...visible, businessProfileId, eventStartsAt: { lte: now }, eventEndsAt: { not: null },
                OR: [{ expiresAt: { gt: now } }, { eventEndsAt: { lte: now } }],
            },
            orderBy: [{ eventStartsAt: 'desc' }, { id: 'desc' }], select: fields,
        });
        const saved = await tx.auditLog.findMany({
            where: { ...archive, targetId: businessProfileId },
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 50,
            select: { metadata: true },
        });
        const events = await totals(tx, rows);
        // Older snapshots have no room. Expose only the report fields from
        // audit metadata, even if more context is recorded in the future.
        const ended = saved.map(s => s.metadata)
            .filter(m => m?.businessProfileId === businessProfileId)
            .map(m => ({
                id: m.id, businessProfileId, caption: m.caption, eventLocation: m.eventLocation ?? null,
                eventStartsAt: m.eventStartsAt, eventEndsAt: m.eventEndsAt,
                attending: m.attending, admitted: m.admitted,
            }));
        return { asOf: now, events: [...events, ...ended] };
    }, { isolationLevel: 'RepeatableRead' });
}

module.exports = { issue, admit, report, expire };
