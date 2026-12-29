'use strict';

// An amount request has no payment, sale or pump lifecycle. The public
// reference helps two people match a conversation at the station.
const { randomInt } = require('node:crypto');
const { refusal } = require('./rideTrips');
const { gradeOf, publicBoards } = require('./fuelBoardService');
const notices = require('../fuelRequestNotices');

const alphabet = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
const reference = () => Array.from({ length: 6 }, () => alphabet[randomInt(alphabet.length)]).join('');
const include = { location: { select: { label: true, businessProfileId: true } } };
const active = { isActive: true, businessProfile: {
    category: 'FUEL', isSuspended: false, isPausedByOwner: false, isPubliclyDiscoverable: true,
} };
const absent = () => refusal(404, 'REQUEST_NOT_FOUND', 'No matching request was found.');
const changed = () => refusal(409, 'REQUEST_CHANGED', 'This request changed. Refresh to check it.');
const pending = now => ({ acknowledgedAt: null, cancelledAt: null, expiresAt: { gt: now } });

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
        const board = (await publicBoards(tx, [locationId], now)).get(locationId);
        if (board.some(line => line.grade === grade && line.state === 'FINISHED')) {
            throw refusal(409, 'GRADE_FINISHED', 'The station just reported this fuel is sold out.');
        }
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
    const now = new Date();
    const match = { id, userId };
    await db.fuelRequest.updateMany({ where: { ...match, ...pending(now) }, data: { cancelledAt: now } });
    const row = await db.fuelRequest.findFirst({ where: match, include });
    if (!row) throw absent();
    if (!row.cancelledAt) throw changed();
    return { request: view(row) };
}

async function queue(db, { businessProfileId, actor }, req) {
    const rows = await db.fuelRequest.findMany({
        where: { ...pending(new Date()), userId: { not: actor.id },
            ...(req.fuelStations ? { locationId: { in: req.fuelStations } } : {}),
            location: { businessProfileId, ...active } },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], take: 100, include,
    });
    return { requests: rows.map(view).filter(row => row.status === 'PENDING') };
}

async function acknowledge(db, { businessProfileId, actor, locationId }, req) {
    const now = new Date();
    const match = { id: req.params.id, locationId, location: { businessProfileId, ...active }, userId: { not: actor.id } };
    const { count } = await db.fuelRequest.updateMany({
        where: { ...match, ...pending(now) }, data: { acknowledgedAt: now, acknowledgedBy: actor.id },
    });
    const row = await db.fuelRequest.findFirst({ where: match, include });
    if (!row) throw absent();
    if (row.acknowledgedBy !== actor.id) throw changed();
    if (count) await notices.notifyCustomer(req.app, row.userId);
    return { request: view(row) };
}

module.exports = { create, current, cancel, queue, acknowledge };
