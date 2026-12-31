'use strict';

const { staffOnDuty } = require('../floorAttention');
const { personName } = require('../names/personName');
const rules = {
    ROOM: { category: 'HOSPITALITY', right: 'hotel.housekeeping.manage', states: ['PENDING', 'IN_PROGRESS', 'FAILED'] },
    STOCK: { category: 'RETAIL', right: 'retail.manage', states: ['OPEN', 'COUNTED'] },
};
const changed = () => Object.assign(new Error('Refresh your duties and check who is responsible.'),
    { statusCode: 409, code: 'DUTY_CHANGED' });
const unavailable = () => Object.assign(new Error('Duty handovers are unavailable.'),
    { statusCode: 503, code: 'DUTY_UNAVAILABLE' });
const validId = id => typeof id === 'string' && id.length <= 64 && id.trim().length > 0;
const newest = [{ createdAt: 'desc' }, { id: 'desc' }];

// A stock count covers a whole product set. Only a complete, single-location
// set can be delegated. The historical creator never changes.
async function jobs(tx, scope, jobId) {
    const { kind, businessProfileId } = scope;
    const where = { businessProfileId, status: { in: rules[kind].states }, ...(jobId ? { id: jobId } : {}) };
    if (kind === 'ROOM') {
        const rows = await tx.hotelHousekeepingTask.findMany({
            where, select: { id: true, employeeId: true, userId: true, updatedAt: true, taskType: true,
                room: { select: { businessProfileId: true, locationId: true, roomNumber: true } } },
        });
        return rows.filter(t => t.room.businessProfileId === businessProfileId && t.userId && t.employeeId)
            .map(t => ({ id: t.id, locationId: t.room.locationId, userId: t.userId, employeeId: t.employeeId,
                version: t.updatedAt, label: 'Room ' + t.room.roomNumber + ' · ' + t.taskType.replaceAll('_', ' ').toLowerCase() }));
    }
    const counts = await tx.stockCount.findMany({
        where, select: { id: true, createdById: true, countNumber: true, updatedAt: true,
            items: { select: { productId: true } } },
    });
    if (!counts.length) return [];
    const ids = [...new Set(counts.flatMap(c => c.items.map(i => i.productId)))];
    const products = await tx.businessProduct.findMany({ where: { businessProfileId, id: { in: ids } },
        select: { id: true, locationId: true } });
    const locations = new Map(products.map(p => [p.id, p.locationId]));
    const accepted = await tx.dutyHandover.findMany({ where: { ...scope, jobId: { in: counts.map(c => c.id) },
        status: 'ACCEPTED' }, distinct: ['jobId'], orderBy: newest, select: { jobId: true, toUserId: true } });
    const assigned = new Map(accepted.map(h => [h.jobId, h.toUserId]));
    const result = [];
    for (const c of counts) {
        const outlets = new Set(c.items.map(i => locations.get(i.productId)));
        if (outlets.size !== 1 || outlets.has(undefined)) continue;
        result.push({ id: c.id, version: c.updatedAt, label: 'Count ' + c.countNumber,
            userId: assigned.get(c.id) ?? c.createdById, locationId: [...outlets][0] });
    }
    return result;
}

function shift(ctx, userId, job, expected) {
    const worker = ctx.staff.find(w => w.userId === userId);
    return worker?.shifts.find((s, i) => s.locationId === job.locationId && worker.can[i](job.locationId) &&
        s.employeeId && s.shiftId && (!expected || s.shiftId === expected) &&
        (ctx.scope.kind !== 'ROOM' || (['HOUSEKEEPER', 'MANAGER', 'SUPERVISOR'].includes(s.role) &&
            (userId !== job.userId || s.employeeId === job.employeeId))));
}

function sameAssignment(h, job) {
    return h && job && h.jobId === job.id && h.fromUserId === job.userId &&
        h.locationId === job.locationId && h.jobVersion.getTime() === job.version.getTime();
}

function valid(ctx, h, job) {
    return sameAssignment(h, job) && h.expiresAt > ctx.now &&
        shift(ctx, h.fromUserId, job, h.fromShiftId) && shift(ctx, h.toUserId, job, h.toShiftId);
}

// Only called after ruling out a live offer. Review never grants a decision.
function reviewReason(ctx, userId, h, job) {
    if (!sameAssignment(h, job)) return null;
    if (!ctx.owner) {
        // The role, outlet and effective grant must belong to the same clock record.
        const worker = ctx.staff.find(w => w.userId === userId);
        if (!job.locationId || !worker?.shifts.some((s, i) => s.shiftId && s.employeeId &&
            s.locationId === job.locationId && ['MANAGER', 'SUPERVISOR'].includes(s.role) &&
            worker.can[i](job.locationId))) return null;
    }
    if (h.status === 'DECLINED' || h.status === 'EXPIRED') return h.status;
    if (h.status !== 'PENDING') return null;
    return h.expiresAt <= ctx.now ? 'EXPIRED' : 'SHIFT_UNAVAILABLE';
}

async function run(db, input, action) {
    const { businessProfileId, kind, userId } = input;
    if (!Object.hasOwn(rules, kind) || !validId(businessProfileId) || !Number.isSafeInteger(userId)) throw changed();
    if (!db.dutyHandover) throw unavailable();
    try {
        return await db.$transaction(async tx => {
            const business = await tx.businessProfile.findFirst({
                where: { id: businessProfileId, category: rules[kind].category }, select: { userId: true },
            });
            if (!business) throw changed();
            const now = new Date();
            const staff = await staffOnDuty(tx, businessProfileId, now, [rules[kind].right], { strictAssignments: true });
            return action(tx, { scope: { businessProfileId, kind }, now, staff, owner: business.userId === userId });
        }, { isolationLevel: 'Serializable' });
    } catch (err) {
        if (['P2021', 'P2022'].includes(err.code)) throw unavailable();
        if (['P2034', 'P2002'].includes(err.code)) throw changed();
        throw err;
    }
}

async function list(db, input) {
    const { userId } = input;
    return run(db, input, async (tx, ctx) => {
        const result = { offers: [], eligible: [], review: [] };
        if (!ctx.owner && !ctx.staff.some(w => w.userId === userId)) return result;
        const open = await jobs(tx, ctx.scope);
        if (!open.length) return result;
        const rows = await tx.dutyHandover.findMany({
            where: { ...ctx.scope, jobId: { in: open.map(j => j.id) } }, distinct: ['jobId'], orderBy: newest,
        });
        const latest = new Map(rows.map(h => [h.jobId, h]));
        const people = await tx.user.findMany({ where: { id: { in: ctx.staff.map(w => w.userId) } },
            select: { id: true, username: true, displayName: true } });
        const names = new Map(people.map(p => [p.id, personName(p)]));
        const peer = id => ({ id, username: names.get(id) || null });
        for (const job of open) {
            const h = latest.get(job.id);
            const item = { jobId: job.id, label: job.label };
            if (h?.status === 'PENDING' && valid(ctx, h, job)) {
                const outgoing = userId === h.fromUserId;
                if (outgoing || userId === h.toUserId) result.offers.push({ ...item,
                    id: h.id, direction: outgoing ? 'OUT' : 'IN', expiresAt: h.expiresAt,
                    peer: peer(outgoing ? h.toUserId : h.fromUserId) });
                continue;
            }
            const reason = reviewReason(ctx, userId, h, job);
            if (reason) result.review.push({ ...item, reason });
            if (job.userId !== userId || !shift(ctx, userId, job)) continue;
            const peers = ctx.staff.filter(w => w.userId !== userId && shift(ctx, w.userId, job)).map(w => peer(w.userId));
            if (peers.length) result.eligible.push({ ...item, peers });
        }
        return result;
    });
}

// A socket is only an invalidation. Never put a guest, job or decision in it.
// Emit after commit so a failed transaction cannot invite a stale action.
function notify(userId, { businessProfileId, kind }) {
    try {
        const live = require('../../src/sockets/liveChannels');
        live.emitUser(userId, live.EVENTS.DUTY_HANDOVER_CHANGED, { businessProfileId, kind });
    } catch {
        // Resume, reconnect and manual refresh also read the current state.
    }
}

async function offer(db, input) {
    const { userId, jobId, toUserId } = input;
    if (!validId(jobId) || !Number.isSafeInteger(toUserId) || toUserId <= 0 || userId === toUserId) throw changed();
    const offered = await run(db, input, async (tx, ctx) => {
        const [job] = await jobs(tx, ctx.scope, jobId);
        if (!job || job.userId !== userId) throw changed();
        const from = shift(ctx, userId, job);
        const to = shift(ctx, toUserId, job);
        if (!from || !to) throw changed();
        const where = { ...ctx.scope, jobId, status: 'PENDING' };
        const old = await tx.dutyHandover.findFirst({ where });
        if (old) {
            if (valid(ctx, old, job)) {
                if (old.toUserId !== toUserId) throw changed();
                return { id: old.id, status: old.status, existing: true };
            }
            const updated = await tx.dutyHandover.updateMany({ where: { ...where, id: old.id },
                data: { decidedAt: ctx.now, status: old.expiresAt <= ctx.now ? 'EXPIRED' : 'SUPERSEDED' } });
            if (updated.count !== 1) throw changed();
        }
        return tx.dutyHandover.create({ data: { ...ctx.scope, jobId, toUserId, fromUserId: userId,
            locationId: job.locationId, jobVersion: job.version, fromShiftId: from.shiftId, toShiftId: to.shiftId,
            createdAt: ctx.now, expiresAt: new Date(+ctx.now + 600000) }, select: { id: true, status: true } });
    });
    if (!offered.existing) notify(toUserId, input);
    return { id: offered.id, status: offered.status };
}

async function decide(db, input) {
    const { id, userId, decision, kind, businessProfileId } = input;
    const status = new Map([['ACCEPT','ACCEPTED'], ['DECLINE','DECLINED'], ['CANCEL','CANCELLED']]).get(decision);
    if (!status || !validId(id)) throw changed();
    const other = await run(db, input, async (tx, ctx) => {
        const where = { ...ctx.scope, id, status: 'PENDING', expiresAt: { gt: ctx.now },
            ...(decision === 'CANCEL' ? { fromUserId: userId } : { toUserId: userId }) };
        const h = await tx.dutyHandover.findFirst({ where });
        if (!h) throw changed();
        const [job] = await jobs(tx, ctx.scope, h.jobId);
        const recipient = valid(ctx, h, job);
        if (!recipient) throw changed();
        const saved = await tx.dutyHandover.updateMany({ where, data: { status, decidedAt: ctx.now } });
        if (saved.count !== 1) throw changed();
        if (decision === 'ACCEPT') {
            const match = { businessProfileId, id: job.id, updatedAt: job.version, status: { in: rules[kind].states } };
            const touched = kind === 'ROOM'
                ? await tx.hotelHousekeepingTask.updateMany({
                    where: { ...match, userId: h.fromUserId, employeeId: job.employeeId },
                    data: { employeeId: recipient.employeeId, userId },
                })
                : await tx.stockCount.updateMany({ where: match, data: { updatedAt: ctx.now } });
            if (touched.count !== 1) throw changed();
        }
        return decision === 'CANCEL' ? h.toUserId : h.fromUserId;
    });
    // The recipient may have Today or the end-shift review open on a second
    // device. Only an acceptance changes both personal duty counts.
    if (status === 'ACCEPTED') notify(userId, input);
    notify(other, input);
    return { id, status };
}

module.exports = { offer, list, decide };
