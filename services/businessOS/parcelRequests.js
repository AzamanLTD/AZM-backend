'use strict';

// A request reserves neither a seat nor space. The carrier takes custody only
// when it inspects the package and issues a waybill in cargoService.addParcel.
const { OPEN_STATUSES, canRequestParcel: open } = require('../transitSearchService');
const { normalizeE164, hashPhone } = require('../identity/phoneHash');
const { tellBusiness, tellPerson } = require('../tellBusiness');
const { holdDeskAccess } = require('./cargoAccess');
const fail = (statusCode, code, message) => { throw Object.assign(new Error(message), { statusCode, code }); };
const invalid = () => fail(400, 'INVALID_PARCEL_REQUEST', 'Check the parcel details and recipient phone.');
const closed = () => fail(409, 'PARCEL_REQUEST_CLOSED', 'This request is no longer open. Refresh the list.');
const text = (v, limit) => {
    if (typeof v !== 'string' || !v.trim() || v.length > limit || /[\x00-\x1f]/.test(v)) invalid();
    return v.trim();
};
function phone(raw) {
    const normalized = typeof raw === 'string' && /^\+?[0-9 ().-]{9,30}$/.test(raw.trim()) && normalizeE164(raw);
    return normalized && /^\+[1-9]\d{8,14}$/.test(normalized) && (!normalized.startsWith('+233') || /^\+233[235]\d{8}$/.test(normalized)) ? normalized : null;
}
const tripFields = { origin: true, destination: true, departureAt: true, status: true, businessProfileId: true,
    businessProfile: { select: { isSuspended: true, isPausedByOwner: true, category: true, isVerified: true } },
    vehicle: { select: { isActive: true } } };
const include = { transitTrip: { select: tripFields } };
function view(row) {
    const { id, transitTripId, senderName, senderPhone, receiverName, receiverPhone, description, size, weightKg, fragile, transitTrip } = row;
    const { origin, destination, departureAt } = transitTrip;
    return { id, transitTripId, senderName, senderPhone, receiverName, receiverPhone, description, size, weightKg, fragile,
        origin, destination, departureAt, ...(row.declinedAt && { declineReason: row.declineReason }),
        status: row.declinedAt ? 'DECLINED' : row.acceptedAt ? 'ACCEPTED' : row.cancelledAt ? 'CANCELLED' : open(transitTrip) ? 'REQUESTED' : 'EXPIRED' };
}
function holdTrip(tx, id) {
    return tx.$queryRawUnsafe('SELECT "id" FROM "TransitTrip" WHERE "id" = $1 FOR UPDATE', id);
}
async function lockTrip(tx, id) {
    await holdTrip(tx, id);
    return tx.transitTrip.findUnique({ where: { id }, select: tripFields });
}
// Send only after commit. Retries return the original record without a second
// notice. Staff read personal details only inside the authorised cargo queue.
async function afterCommit(app, userId, { row, changed }) {
    if (app && changed) {
        await tellBusiness(app, {
            businessProfileId: row.transitTrip.businessProfileId,
            rights: ['transit.cargo.manage'], except: userId,
            opens: 'TRIP', ids: { tripId: row.transitTripId, parcelQueue: '1' },
            title: row.cancelledAt ? 'Parcel request cancelled' : 'New parcel request',
            body: row.cancelledAt
                ? 'The sender withdrew a request before inspection. Check the remaining requests in Cargo.'
                : 'Open Parcel requests in Cargo and inspect the parcel before accepting it.',
        });
    }
    return view(row);
}
async function create(db, userId, body, app) {
    const { size, weightKg, fragile } = body;
    const requestId = text(body.requestId, 36).toLowerCase();
    const receiverPhone = phone(body.receiverPhone);
    if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(requestId) || !receiverPhone ||
        !['SMALL', 'MEDIUM', 'LARGE'].includes(size) || !Number.isFinite(weightKg) || weightKg <= 0 || weightKg > 5000 ||
        typeof fragile !== 'boolean') invalid();
    const fields = { size, weightKg, fragile, receiverPhone, transitTripId: text(body.transitTripId, 100),
        description: text(body.description, 300), receiverName: text(body.receiverName, 120) };
    const result = await db.$transaction(async tx => {
        // Serialize client retries, including concurrent submissions against different trips.
        await tx.$queryRawUnsafe('SELECT "id" FROM "User" WHERE "id" = $1 FOR UPDATE', userId);
        const prior = await tx.parcelRequest.findUnique({ where: { userId_requestId: { userId, requestId } }, include });
        if (prior) {
            if (Object.keys(fields).some(k => fields[k] !== prior[k])) fail(409, 'REQUEST_ID_CONFLICT', 'These details changed. Start a new request.');
            return { row: prior, changed: false };
        }
        const user = await tx.user.findUnique({ where: { id: userId }, select: {
            displayName: true, username: true, phoneVerified: true, phoneNumber: true, phoneHash: true, isDeleted: true,
        } });
        const senderPhone = phone(user?.phoneNumber);
        if (!senderPhone || user.isDeleted || !user.phoneVerified || user.phoneHash !== hashPhone(senderPhone)) {
            fail(403, 'PHONE_VERIFICATION_REQUIRED', 'Verify your phone before sending a parcel.');
        }
        const trip = await lockTrip(tx, fields.transitTripId);
        if (!open(trip)) fail(409, 'TRIP_CLOSED', 'Choose an available departure.');
        await require('./parcelLimits').enforce(tx, trip.businessProfileId, fields);
        const senderName = text(user.displayName?.trim() || user.username, 120);
        const row = await tx.parcelRequest.create({ data: { userId, requestId, senderName, senderPhone, ...fields }, include });
        return { row, changed: true };
    });
    return afterCommit(app, userId, result);
}
// The boundary remains usable after a request is accepted or cancelled.
const boundary = require('./parcelBoundary');
async function page(db, where, direction, cursor) {
    const rows = await db.parcelRequest.findMany({
        where: { ...where, ...boundary(cursor, direction) }, include,
        orderBy: [{ createdAt: direction }, { id: direction }], take: 101,
    });
    const last = rows[99];
    return {
        requests: rows.slice(0, 100).map(view),
        nextCursor: rows.length > 100 ? `${last.createdAt.toISOString()}~${last.id}` : null,
    };
}
async function mine(db, userId, cursor) {
    return page(db, { userId }, 'desc', cursor);
}
async function ownedRequest(db, userId, id) {
    const row = userId && typeof id === 'string' && /^[A-Za-z0-9_-]{1,200}$/.test(id) &&
        await db.parcelRequest.findFirst({ where: { id, userId }, include });
    if (!row) fail(404, 'PARCEL_REQUEST_NOT_FOUND', 'Request not found.');
    return row;
}
async function myRequest(db, userId, id) {
    return view(await ownedRequest(db, userId, id));
}
async function waiting(db, businessProfileId, tripId, cursor) {
    if (!businessProfileId) fail(403, 'BUSINESS_REQUIRED', 'Select a business.');
    return page(db, {
        ...(tripId != null && { transitTripId: text(tripId, 100) }),
        cancelledAt: null, declinedAt: null, acceptedAt: null,
        transitTrip: { businessProfileId, departureAt: { gt: new Date() }, status: { in: OPEN_STATUSES },
            businessProfile: { category: 'LOGISTICS', isVerified: true, isSuspended: false, isPausedByOwner: false },
            vehicle: { isActive: true } },
    }, 'asc', cursor);
}
// Decisions are final. A retry can acknowledge the same decision without
// broadcasting it twice or overwriting the original member of staff.
async function decline(db, input) {
    const { businessProfileId, actor, id, reason, app } = input;
    if (!businessProfileId || !actor?.id) fail(403, 'BUSINESS_REQUIRED', 'Select a business.');
    if (!['SIZE', 'WEIGHT', 'CONTENTS', 'CAPACITY', 'OTHER'].includes(reason)) {
        fail(400, 'INVALID_DECLINE_REASON', 'Choose why the parcel cannot travel.');
    }
    const { row, changed } = await db.$transaction(async tx => {
        const scope = { id, transitTrip: { businessProfileId } };
        const prior = await tx.parcelRequest.findFirst({ where: scope, select: { transitTripId: true } });
        if (!prior) fail(404, 'REQUEST_NOT_FOUND', 'Parcel request unavailable.');
        const trip = await lockTrip(tx, prior.transitTripId);
        await holdDeskAccess(tx, input);
        const row = await tx.parcelRequest.findFirst({ where: scope, include });
        if (!row || !trip || row.transitTripId !== prior.transitTripId) closed();
        if (row.declinedAt && row.declineReason === reason) return { row, changed: false };
        if (row.acceptedAt || row.cancelledAt || row.declinedAt || !open(trip)) closed();
        const data = { declinedAt: new Date(), declineReason: reason, declinedById: actor.id };
        const result = await tx.parcelRequest.updateMany({
            where: { id, transitTripId: row.transitTripId, acceptedAt: null, cancelledAt: null, declinedAt: null }, data,
        });
        if (result.count !== 1) closed();
        return { row: { ...row, ...data }, changed: true };
    });
    if (changed && app) await tellPerson(app, {
        userId: row.userId, title: 'Parcel request declined',
        body: 'Open your parcel requests to see why and choose another departure.',
        // Link to the saved request, never the sender's submission retry key.
        payload: {
            type: 'PARCEL_REQUEST_DECLINED',
            requestId: row.id,
            action: 'OPEN_TRANSIT_TRIPS',
            route: '/marketplace/transit/my-trips',
        },
    });
    return view(row);
}

async function cancel(db, userId, id, app) {
    const result = await db.$transaction(async tx => {
        // A second tap must see the first withdrawal. Read under the same
        // departure lock as acceptance and decline before deciding.
        const prior = await ownedRequest(tx, userId, id);
        if (prior.cancelledAt) return { row: prior, changed: false };
        await holdTrip(tx, prior.transitTripId);
        const row = await ownedRequest(tx, userId, id);
        if (row.transitTripId !== prior.transitTripId) closed();
        if (row.cancelledAt) return { row, changed: false };
        if (row.declinedAt || row.acceptedAt || !open(row.transitTrip)) closed();
        const cancelledAt = new Date();
        const changed = await tx.parcelRequest.updateMany({ where: { id, userId, declinedAt: null, acceptedAt: null, cancelledAt: null }, data: { cancelledAt } });
        if (!changed.count) closed();
        return { row: { ...row, cancelledAt }, changed: true };
    });
    return afterCommit(app, userId, result);
}
async function claim(tx, businessProfileId, requestId, data) {
    const id = text(requestId, 100);
    const trip = await lockTrip(tx, data.transitTripId);
    if (!open(trip) || trip.businessProfileId !== businessProfileId) closed();
    const row = await tx.parcelRequest.findFirst({ where: { id, transitTripId: data.transitTripId, declinedAt: null, acceptedAt: null, cancelledAt: null } });
    if (!row) closed();
    if (data.priceGhs == null || data.priceUsdc != null || data.senderUserId !== row.userId ||
        phone(data.senderPhone) !== row.senderPhone || phone(data.receiverPhone) !== row.receiverPhone ||
        ['senderName', 'receiverName', 'description', 'fragile'].some(k => data[k] !== row[k])) {
        fail(409, 'PARCEL_REQUEST_MISMATCH', 'Check the original contacts and parcel details before intake.');
    }
    await require('./parcelLimits').enforce(tx, businessProfileId, { ...data, size: row.size });
    const changed = await tx.parcelRequest.updateMany({ where: { id, declinedAt: null, acceptedAt: null, cancelledAt: null }, data: { acceptedAt: new Date() } });
    if (!changed.count) closed();
    return id;
}
module.exports = { create, mine, myRequest, waiting, cancel, decline, claim };
