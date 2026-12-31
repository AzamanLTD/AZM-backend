'use strict';

// An amount request has no payment, sale or pump lifecycle. The public
// reference helps two people match a conversation at the station.
const { randomInt } = require('node:crypto');
const { refusal } = require('./rideTrips');
const { gradeOf, publicBoards } = require('./fuelBoardService');
const notices = require('../fuelRequestNotices');
const { holdFuelAccess } = require('../access/fuelBoardAccess');

const alphabet = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
const reference = () => Array.from({ length: 6 }, () => alphabet[randomInt(alphabet.length)]).join('');
const include = { location: { select: { label: true, businessProfileId: true } } };
const active = { isActive: true, businessProfile: {
    category: 'FUEL', isSuspended: false, isPausedByOwner: false, isPubliclyDiscoverable: true,
} };
const absent = () => refusal(404, 'REQUEST_NOT_FOUND', 'No matching request was found.');
const changed = () => refusal(409, 'REQUEST_CHANGED', 'This request changed. Refresh to check it.');
const pending = now => ({ acknowledgedAt: null, cancelledAt: null, expiresAt: { gt: now } });

// Prices are optional. Only a current, explicit report of no stock blocks
// the selected grade, with exactly the same freshness rule as the public board.
async function checkStock(db, locationId, grade, now) {
    const board = (await publicBoards(db, [locationId], now)).get(locationId);
    if (board.some(line => line.grade === grade && line.state === 'FINISHED')) {
        throw refusal(409, 'GRADE_FINISHED', 'The station just reported this fuel is sold out.');
    }
}

function view(row) {
    if (!row) return null;
    const status = row.acknowledgedAt ? 'ACKNOWLEDGED' : row.cancelledAt ? 'CANCELLED'
        : row.expiresAt <= new Date() ? 'EXPIRED' : 'PENDING';
    return {
        id: row.id, locationId: row.locationId, station: row.location.label,
        businessProfileId: row.location.businessProfileId, grade: row.grade,
        amountGhs: row.amountGhs.toFixed(2), reference: row.reference, status,
        createdAt: row.createdAt, expiresAt: row.expiresAt, acknowledgedAt: row.acknowledgedAt,
    };
}

async function current(db, userId) {
    const latest = await db.fuelRequest.findFirst({
        where: { userId, expiresAt: { gt: new Date() } },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], include,
    });
    return { request: latest?.cancelledAt ? null : view(latest) };
}

async function create(db, app, userId, body) {
    const { businessProfileId, locationId, amountGhs, requestId } = body || {};
    const grade = gradeOf(body?.grade);
    if (![businessProfileId, locationId].every(v => typeof v === 'string' && v.trim() && v.length < 128) ||
        typeof amountGhs !== 'string' || !/^(0|[1-9]\d{0,5})\.\d{2}$/.test(amountGhs) || amountGhs === '0.00' ||
        typeof requestId !== 'string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(requestId)) {
        throw refusal(400, 'INVALID_FUEL_REQUEST', 'Check the station, fuel and amount in cedis.');
    }

    const save = () => db.$transaction(async tx => {
        // Lock the driver before checking their queue, including the empty case.
        await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${userId} FOR UPDATE`;
        const previous = await tx.fuelRequest.findUnique({
            where: { userId_requestId: { userId, requestId } }, include,
        });
        if (previous) {
            if (previous.location.businessProfileId !== businessProfileId || previous.locationId !== locationId ||
                previous.grade !== grade || previous.amountGhs.toFixed(2) !== amountGhs) throw changed();
            return { request: view(previous) };
        }
        // An earlier request is replayable even if the station has since
        // closed. For a new request, wait for edits before reading stock,
        // including a first report when this grade has no existing row.
        const [locked] = await tx.$queryRaw`
            SELECT l.id FROM "BusinessProfile" b JOIN "BusinessLocation" l ON l."businessProfileId" = b.id
            WHERE b.id = ${businessProfileId} AND l.id = ${locationId} FOR SHARE OF b, l`;
        if (!locked) throw refusal(404, 'STATION_UNAVAILABLE', 'This station is unavailable.');
        await tx.$queryRaw`
            SELECT id FROM "FuelBoardEntry"
            WHERE "locationId" = ${locationId} AND grade = ${grade} FOR SHARE`;
        const now = new Date();
        if (await tx.fuelRequest.findFirst({ where: { userId, ...pending(now) } })) {
            throw refusal(409, 'REQUEST_PENDING', 'Check your current request before sending another.');
        }
        const recent = await tx.fuelRequest.count({ where: { userId, createdAt: { gt: new Date(+now - 900000) } } });
        if (recent >= 5) throw refusal(429, 'REQUEST_LIMIT', 'Please wait before requesting fuel again.');
        const outlet = await tx.businessLocation.findFirst({
            where: { id: locationId, businessProfileId, ...active }, select: { id: true },
        });
        if (!outlet) throw refusal(404, 'STATION_UNAVAILABLE', 'This station is unavailable.');
        await checkStock(tx, locationId, grade, now);
        const recipients = (await notices.recipients(tx, { businessProfileId, locationId })).filter(id => id !== userId);
        if (!recipients.length) throw refusal(409, 'NO_ATTENDANT', 'Nobody is set up to receive requests at this station.');
        const saved = await tx.fuelRequest.create({ data: {
            locationId, userId, requestId, reference: reference(), grade, amountGhs,
            createdAt: now, expiresAt: new Date(+now + 600000),
        }, include });
        return { request: view(saved), recipients };
    });

    let result;
    for (let attempt = 0; attempt < 3; attempt++) {
        try { result = await save(); break; } catch (error) {
            if (error.code !== 'P2002' || attempt === 2) throw error;
        }
    }
    if (result.recipients) await notices.notifyStaff(app, result.recipients, businessProfileId);
    return { request: result.request };
}

async function cancel(db, userId, id) {
    return db.$transaction(async tx => {
        // An attendant may still hold this row. Only time after the wait
        // counts, even when the driver tapped before the deadline.
        const [locked] = await tx.$queryRaw`
            SELECT id FROM "FuelRequest" WHERE id = ${id} AND "userId" = ${userId} FOR UPDATE`;
        if (!locked) throw absent();
        const now = new Date();
        const match = { id, userId };
        await tx.fuelRequest.updateMany({ where: { ...match, ...pending(now) }, data: { cancelledAt: now } });
        const row = await tx.fuelRequest.findFirst({ where: match, include });
        if (!row?.cancelledAt) throw changed();
        return { request: view(row) };
    });
}

const pageSize = 100;
const cursorFor = row => Buffer.from(`${row.createdAt.getTime()}:${row.id}`).toString('base64url');

// A cursor is only a sort boundary, never a grant. Keeping both keys allows
// the last request on a page to disappear without skipping its neighbours.
function afterCursor(cursor) {
    if (cursor === undefined) return {};
    const invalid = () => refusal(400, 'INVALID_CURSOR', 'Refresh the station requests.');
    if (typeof cursor !== 'string' || !/^[A-Za-z0-9_-]{1,160}$/.test(cursor)) throw invalid();
    const decoded = Buffer.from(cursor, 'base64url').toString('utf8');
    const match = /^(\d{1,13}):([A-Za-z0-9_-]{1,100})$/.exec(decoded);
    if (!match) throw invalid();
    const createdAt = new Date(Number(match[1]));
    const id = match[2];
    if (cursorFor({ createdAt, id }) !== cursor) throw invalid();
    return { OR: [{ createdAt: { gt: createdAt } }, { createdAt, id: { gt: id } }] };
}

async function queue(db, { businessProfileId, actor }, req) {
    const boundary = afterCursor(req.query?.cursor);
    const rows = await db.fuelRequest.findMany({
        where: { ...pending(new Date()), ...boundary, userId: { not: actor.id },
            ...(req.fuelStations ? { locationId: { in: req.fuelStations } } : {}),
            location: { businessProfileId, ...active } },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], take: pageSize + 1, include,
    });
    const requests = rows.slice(0, pageSize).map(view).filter(row => row.status === 'PENDING');
    if (rows.length > pageSize) return { requests, nextCursor: cursorFor(rows[pageSize - 1]) };
    return { requests };
}

// A lost acknowledgement response removes the row from the pending queue.
// Only its attendant can recover that confirmation, during the same live
// request window. A read must never trigger a write or a second notice.
async function readRequest(db, { businessProfileId, actor, locationId }, req) {
    const row = await db.fuelRequest.findFirst({
        where: {
            id: req.params.id, locationId, location: { businessProfileId, ...active },
            userId: { not: actor.id }, expiresAt: { gt: new Date() }, cancelledAt: null,
            OR: [{ acknowledgedAt: null }, { acknowledgedBy: actor.id }],
        },
        include,
    });
    if (!row || row.expiresAt <= new Date()) throw absent();
    return { request: view(row) };
}

async function acknowledge(db, { businessProfileId, actor, locationId }, req) {
    const match = { id: req.params.id, locationId, location: { businessProfileId, ...active }, userId: { not: actor.id } };
    const result = await db.$transaction(async tx => {
        // Lock the reviewed outlet and request before reading stock. The
        // station FK also protects a grade that has no board entry yet.
        const [locked] = await tx.$queryRaw`
            SELECT b."userId" AS "ownerId", b."isTesting", b."isSuspended", r.grade FROM "BusinessProfile" b
            JOIN "BusinessLocation" l ON l."businessProfileId" = b.id
            JOIN "FuelRequest" r ON r."locationId" = l.id
            WHERE b.id = ${businessProfileId} AND l.id = ${locationId}
              AND r.id = ${req.params.id} AND r."userId" <> ${actor.id}
            FOR SHARE OF b FOR UPDATE OF l, r`;
        if (!locked) throw absent();
        await tx.$queryRaw`
            SELECT id FROM "FuelBoardEntry"
            WHERE "locationId" = ${locationId} AND grade = ${locked.grade} FOR SHARE`;
        // The attendant's grant or the station may have changed while the
        // request waited for the previous shift's write to finish.
        const row = await tx.fuelRequest.findFirst({ where: match, include });
        if (!row) throw absent();
        await holdFuelAccess(tx, { businessProfileId, locationId, actor, context: req.businessContext, business: locked });
        if (row.acknowledgedAt && row.acknowledgedBy === actor.id) return { request: view(row) };
        const now = new Date();
        if (row.acknowledgedAt || row.cancelledAt || row.expiresAt <= now) throw changed();
        await checkStock(tx, locationId, row.grade, now);
        const acknowledgedAt = new Date();
        const { count } = await tx.fuelRequest.updateMany({
            where: { ...match, ...pending(acknowledgedAt) }, data: { acknowledgedAt, acknowledgedBy: actor.id },
        });
        if (count !== 1) throw changed();
        return { request: view({ ...row, acknowledgedAt }), userId: row.userId };
    });
    if (result.userId != null) await notices.notifyCustomer(req.app, result.userId);
    return { request: result.request };
}

module.exports = { create, current, cancel, queue, readRequest, acknowledge };
