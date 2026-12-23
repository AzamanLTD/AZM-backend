// services/presence/beaconRegistryService.js
// =============================================================================
// The beacon registry: which Bluetooth beacon stands in which business
// location.
//
// A business registers each beacon it installs with the identifiers the
// beacon broadcasts (iBeacon UUID/major/minor or Eddystone-UID
// namespace/instance), or asks Azaman to generate identifiers and then
// programs the beacon with them. A live key is unique across the platform
// (PresenceBeacon_live_beaconKey_key), so one beacon can never place a person
// at two businesses.
//
// Rotating retires the row and registers a new one (rotatedFromId), so the
// old identifiers stop matching at once — used when a beacon is replaced, or
// when its identifiers may have been copied. Retiring is a soft delete: the
// row stays as history.
//
// Every function takes the business the caller acts for (resolved by
// requirePermission, never from the request body) and refuses anything that
// belongs to another business with 404.
// =============================================================================
'use strict';

const {
    FRAME_IBEACON,
    FRAME_TYPES,
    BeaconKeyError,
    identifiersFromBody,
    generateIdentifiers,
    platformUuid,
    platformEddystoneNamespace,
} = require('./beaconKey');
const { PresenceError } = require('./presenceService');

const MAX_LABEL = 80;
const MAX_ZONE = 60;
const MAX_FLOOR = 20;
const GENERATE_ATTEMPTS = 8;

const BEACON_SELECT = {
    id: true,
    locationId: true,
    label: true,
    frameType: true,
    beaconKey: true,
    ibeaconUuid: true,
    major: true,
    minor: true,
    eddystoneNamespace: true,
    eddystoneInstance: true,
    zone: true,
    floor: true,
    isActive: true,
    lastSeenAt: true,
    retiredAt: true,
    rotatedFromId: true,
    createdAt: true,
    location: { select: { label: true } },
};

const iso = (d) => (d ? new Date(d).toISOString() : null);

function beaconView(row) {
    return {
        id: row.id,
        locationId: row.locationId,
        locationLabel: row.location ? row.location.label : null,
        label: row.label,
        frameType: row.frameType,
        beaconKey: row.beaconKey,
        ibeaconUuid: row.ibeaconUuid,
        major: row.major,
        minor: row.minor,
        eddystoneNamespace: row.eddystoneNamespace,
        eddystoneInstance: row.eddystoneInstance,
        zone: row.zone,
        floor: row.floor,
        isActive: row.isActive,
        lastSeenAt: iso(row.lastSeenAt),
        retiredAt: iso(row.retiredAt),
        rotatedFromId: row.rotatedFromId,
        createdAt: iso(row.createdAt),
    };
}

function optionalText(value, label, max) {
    if (value === undefined) return undefined;
    if (value === null) return null;
    if (typeof value !== 'string') throw new PresenceError(400, 'VALIDATION', `${label} must be text.`);
    const t = value.trim();
    if (t.length > max) throw new PresenceError(400, 'VALIDATION', `${label} can be at most ${max} characters.`);
    return t || null;
}

function requiredLabel(value) {
    const t = optionalText(value, 'The name', MAX_LABEL);
    if (!t) throw new PresenceError(400, 'VALIDATION', 'Give the beacon a name, like "Front door".');
    return t;
}

const isUniqueViolation = (err) => err && (err.code === 'P2002'
    || /PresenceBeacon_live_beaconKey_key|unique constraint/i.test(String(err.message || '')));

const keyTaken = () => new PresenceError(409, 'BEACON_KEY_TAKEN',
    'A beacon with these identifiers is already registered on Azaman. Check the identifiers, or rotate to new ones.');

async function locationsOf(prisma, businessProfileId) {
    const rows = await prisma.businessLocation.findMany({
        where: { businessProfileId },
        select: { id: true, label: true, isActive: true },
        orderBy: [{ isPrimary: 'desc' }, { createdAt: 'asc' }],
    });
    return rows.map((r) => ({ id: r.id, label: r.label, isActive: r.isActive }));
}

async function ownLocation(prisma, businessProfileId, locationId) {
    if (typeof locationId !== 'string' || !locationId || locationId.length > 64) {
        throw new PresenceError(400, 'VALIDATION', 'Choose a location.');
    }
    const loc = await prisma.businessLocation.findFirst({
        where: { id: locationId, businessProfileId },
        select: { id: true },
    });
    if (!loc) throw new PresenceError(404, 'LOCATION_NOT_FOUND', 'That location is not one of yours.');
    return loc;
}

async function ownBeacon(prisma, businessProfileId, id) {
    if (typeof id !== 'string' || !id || id.length > 64) throw new PresenceError(404, 'BEACON_NOT_FOUND', 'Beacon not found.');
    const row = await prisma.presenceBeacon.findFirst({ where: { id, businessProfileId }, select: BEACON_SELECT });
    if (!row) throw new PresenceError(404, 'BEACON_NOT_FOUND', 'Beacon not found.');
    return row;
}

function parseIdentifiers(frameType, body, { generate }) {
    if (!FRAME_TYPES.includes(frameType)) {
        throw new PresenceError(400, 'VALIDATION', 'frameType must be IBEACON or EDDYSTONE_UID.');
    }
    if (generate) return null;
    try {
        return identifiersFromBody(frameType, body);
    } catch (err) {
        if (err instanceof BeaconKeyError) throw new PresenceError(400, 'VALIDATION', err.message);
        throw err;
    }
}

const blankIds = () => ({
    ibeaconUuid: null, major: null, minor: null, eddystoneNamespace: null, eddystoneInstance: null,
});

/**
 * Create with the given identifiers, or with fresh ones. Fresh ones are
 * checked against the live keys BEFORE the insert, because a failed insert
 * would abort the surrounding transaction (rotation runs in one); the unique
 * index still decides a race, which surfaces as BEACON_KEY_TAKEN.
 */
async function createWithIdentifiers(db, data, frameType, ids) {
    let chosen = ids;
    for (let i = 0; !chosen && i < GENERATE_ATTEMPTS; i += 1) {
        const candidate = generateIdentifiers(frameType);
        const clash = await db.presenceBeacon.findFirst({
            where: { beaconKey: candidate.beaconKey, retiredAt: null },
            select: { id: true },
        });
        if (!clash) chosen = candidate;
    }
    if (!chosen) throw keyTaken();
    try {
        return await db.presenceBeacon.create({
            data: { ...data, frameType, ...blankIds(), ...chosen },
            select: BEACON_SELECT,
        });
    } catch (err) {
        if (isUniqueViolation(err)) throw keyTaken();
        throw err;
    }
}

async function listBeacons(prisma, businessProfileId, { locationId } = {}) {
    const where = { businessProfileId };
    if (locationId) where.locationId = String(locationId);
    const rows = await prisma.presenceBeacon.findMany({
        where,
        select: BEACON_SELECT,
        orderBy: [{ retiredAt: { sort: 'asc', nulls: 'first' } }, { createdAt: 'asc' }],
    });
    return {
        platformIbeaconUuid: platformUuid(),
        platformEddystoneNamespace: platformEddystoneNamespace(),
        locations: await locationsOf(prisma, businessProfileId),
        beacons: rows.map(beaconView),
    };
}

async function registerBeacon(prisma, businessProfileId, body = {}, { actorId = null } = {}) {
    const frameType = String(body.frameType || FRAME_IBEACON).toUpperCase();
    const generate = body.generate === true;
    const ids = parseIdentifiers(frameType, body, { generate });
    await ownLocation(prisma, businessProfileId, body.locationId);
    const data = {
        businessProfileId,
        locationId: body.locationId,
        label: requiredLabel(body.label),
        zone: optionalText(body.zone, 'The zone', MAX_ZONE) ?? null,
        floor: optionalText(body.floor, 'The floor', MAX_FLOOR) ?? null,
        isActive: body.isActive === undefined ? true : body.isActive === true,
        createdById: actorId,
    };
    const row = await createWithIdentifiers(prisma, data, frameType, ids);
    return beaconView(row);
}

async function updateBeacon(prisma, businessProfileId, id, body = {}) {
    const row = await ownBeacon(prisma, businessProfileId, id);
    if (row.retiredAt) throw new PresenceError(409, 'BEACON_RETIRED', 'This beacon is retired.');
    const data = {};
    if (body.label !== undefined) data.label = requiredLabel(body.label);
    if (body.zone !== undefined) data.zone = optionalText(body.zone, 'The zone', MAX_ZONE);
    if (body.floor !== undefined) data.floor = optionalText(body.floor, 'The floor', MAX_FLOOR);
    if (body.isActive !== undefined) {
        if (typeof body.isActive !== 'boolean') throw new PresenceError(400, 'VALIDATION', 'isActive must be true or false.');
        data.isActive = body.isActive;
    }
    if (!Object.keys(data).length) return beaconView(row);
    const updated = await prisma.presenceBeacon.update({ where: { id: row.id }, data, select: BEACON_SELECT });
    return beaconView(updated);
}

async function rotateBeacon(prisma, businessProfileId, id, body = {}, { actorId = null } = {}) {
    const row = await ownBeacon(prisma, businessProfileId, id);
    if (row.retiredAt) throw new PresenceError(409, 'BEACON_RETIRED', 'This beacon is retired.');
    const given = ['ibeaconUuid', 'major', 'minor', 'eddystoneNamespace', 'eddystoneInstance']
        .some((k) => body[k] !== undefined && body[k] !== null && body[k] !== '');
    const ids = parseIdentifiers(row.frameType, body, { generate: !given });
    if (ids && ids.beaconKey === row.beaconKey) {
        throw new PresenceError(400, 'VALIDATION', 'The new identifiers are the same as the old ones.');
    }
    // Retire first (the partial unique index ignores retired keys), then
    // register the replacement; one transaction, so a clash undoes both.
    return prisma.$transaction(async (tx) => {
        const now = new Date();
        const { count } = await tx.presenceBeacon.updateMany({
            where: { id: row.id, businessProfileId, retiredAt: null },
            data: { retiredAt: now, isActive: false },
        });
        if (count !== 1) throw new PresenceError(409, 'BEACON_RETIRED', 'This beacon is retired.');
        const created = await createWithIdentifiers(tx, {
            businessProfileId,
            locationId: row.locationId,
            label: row.label,
            zone: row.zone,
            floor: row.floor,
            isActive: true,
            rotatedFromId: row.id,
            createdById: actorId,
        }, row.frameType, ids);
        return { beacon: beaconView(created), retiredId: row.id };
    });
}

async function retireBeacon(prisma, businessProfileId, id) {
    const row = await ownBeacon(prisma, businessProfileId, id);
    if (!row.retiredAt) {
        await prisma.presenceBeacon.updateMany({
            where: { id: row.id, businessProfileId, retiredAt: null },
            data: { retiredAt: new Date(), isActive: false },
        });
    }
    return { retiredId: row.id };
}

module.exports = {
    beaconView,
    listBeacons,
    registerBeacon,
    updateBeacon,
    rotateBeacon,
    retireBeacon,
};
