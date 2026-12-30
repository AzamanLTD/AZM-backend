// services/businessOS/fuelBoardService.js
// =============================================================================
// What fuel a station has and what it costs, as its own people say it.
//
// Two facts, each with its own time: whether there is any (saidAt) and the
// price (pricedAt). A word on stock grows old: after FRESH_HOURS nobody knows,
// and the board says so instead of repeating it. Information only. Nothing is
// sold, held or paid through it.
// =============================================================================
'use strict';

const { refusal } = require('./rideTrips');
const { audit } = require('../../utils/audit');
const { holdFuelAccess } = require('../access/fuelBoardAccess');

const GRADES = Object.freeze([
    Object.freeze({ id: 'PETROL', label: 'Petrol', unit: 'litre' }),
    Object.freeze({ id: 'PREMIUM', label: 'Premium petrol', unit: 'litre' }),
    Object.freeze({ id: 'DIESEL', label: 'Diesel', unit: 'litre' }),
    Object.freeze({ id: 'LPG', label: 'Gas (LPG)', unit: 'kilogram' }),
]);
const GRADE_IDS = GRADES.map((g) => g.id);
const FRESH_HOURS = 12;
// Far above any pump price: catches 1550 typed for 15.50.
const MAX_PRICE_GHS = 200;
const HOUR_MS = 60 * 60 * 1000;

const gradeOf = (value) => {
    const id = String(value ?? '').toUpperCase();
    if (!GRADE_IDS.includes(id)) throw refusal(400, 'GRADE_UNKNOWN', 'Choose petrol, premium petrol, diesel or gas.');
    return id;
};

/** "15.5" or 15.5 is '15.50'. */
const priceOf = (value) => {
    const text = typeof value === 'number' || typeof value === 'string' ? String(value).trim() : '';
    if (!/^\d{1,6}(\.\d{1,2})?$/.test(text) || Number(text) <= 0) {
        throw refusal(400, 'PRICE_INVALID', 'Give the price in cedis, like 15.50.');
    }
    if (Number(text) > MAX_PRICE_GHS) {
        throw refusal(400, 'PRICE_TOO_HIGH', `Check the price: it is more than GH₵${MAX_PRICE_GHS} for one litre or kilogram.`);
    }
    return Number(text).toFixed(2);
};

/** One line of a board, the same for drivers and for the station. */
const lineOf = (row, now) => {
    const grade = GRADES.find((g) => g.id === row.grade);
    const age = now.getTime() - new Date(row.saidAt).getTime();
    const fresh = age >= 0 && age <= FRESH_HOURS * HOUR_MS;
    return {
        grade: grade.id,
        label: grade.label,
        unit: grade.unit,
        state: !fresh ? 'NOT_CONFIRMED' : row.isAvailable ? 'AVAILABLE' : 'FINISHED',
        saidAt: row.saidAt,
        priceGhs: row.priceGhs === null || row.priceGhs === undefined ? null : Number(row.priceGhs).toFixed(2),
        pricedAt: row.pricedAt ?? null,
    };
};
const inOrder = (rows) => [...rows].sort((a, b) => GRADE_IDS.indexOf(a.grade) - GRADE_IDS.indexOf(b.grade));

/** Boards of these stations by location id. Never says who wrote a line. */
async function publicBoards(prisma, locationIds, now = new Date()) {
    const boards = new Map(locationIds.map((id) => [id, []]));
    if (!locationIds.length) return boards;
    const rows = await prisma.fuelBoardEntry.findMany({
        where: { locationId: { in: locationIds } },
        select: { locationId: true, grade: true, isAvailable: true, saidAt: true, priceGhs: true, pricedAt: true },
    });
    for (const row of inOrder(rows)) boards.get(row.locationId).push(lineOf(row, now));
    return boards;
}

async function mustSellFuel(prisma, businessProfileId) {
    const business = await prisma.businessProfile.findUnique({ where: { id: businessProfileId }, select: { category: true } });
    if (!business || business.category !== 'FUEL') throw refusal(409, 'NOT_A_FUEL_BUSINESS', 'Only a fuel station has a fuel board.');
}
// Serialize a station edit with amount requests and acknowledgements. Include
// the station itself so a grade that has not yet been listed is protected.
// Bulk prices lock stations in a stable order and require business-wide rights.
async function editBoard(prisma, input, allStations, write) {
    const { businessProfileId, actor, context, ipAddress } = input;
    const locationId = allStations ? null : input.locationId;
    if (!allStations && !locationId) throw refusal(404, 'STATION_NOT_FOUND', 'That station was not found.');
    return prisma.$transaction(async tx => {
        // A bulk review covers the entire set, including stations which may
        // be reactivated. Block new station inserts at the parent as well.
        if (allStations) await tx.$queryRaw`SELECT id FROM "BusinessProfile" WHERE id = ${businessProfileId} FOR UPDATE`;
        const [business] = await tx.$queryRaw`
            SELECT "userId" AS "ownerId", category::text, "isTesting", "isSuspended"
            FROM "BusinessProfile" WHERE id = ${businessProfileId} FOR SHARE`;
        if (business?.category !== 'FUEL') throw refusal(409, 'NOT_A_FUEL_BUSINESS', 'Only a fuel station has a fuel board.');
        const locked = await tx.$queryRaw`
            SELECT id, label, "isActive" FROM "BusinessLocation"
            WHERE "businessProfileId" = ${businessProfileId}
            AND (${allStations} OR id = ${locationId}) ORDER BY id FOR UPDATE`;
        const stations = locked.filter(station => station.isActive);
        if (!allStations && !stations.length) throw refusal(404, 'STATION_NOT_FOUND', 'That station was not found.');
        await tx.$queryRaw`
            SELECT e.id FROM "FuelBoardEntry" e JOIN "BusinessLocation" l ON e."locationId" = l.id
            WHERE l."businessProfileId" = ${businessProfileId} AND l."isActive"
            AND (${allStations} OR l.id = ${locationId}) ORDER BY e.id FOR UPDATE OF e`;
        const role = await holdFuelAccess(tx, { businessProfileId, locationId, actor, context, business });
        const record = (action, details) => audit(tx, {
            actorId: actor.id, actorName: actor.username, action, ipAddress,
            targetType: allStations ? 'BUSINESS' : 'BUSINESS_LOCATION',
            targetId: locationId ?? businessProfileId,
            metadata: { ...details, ...(!allStations && { station: stations[0].label }),
                businessProfileId, _bizAudit: true, role },
        }, { throwOnError: true });
        return write(tx, record, input.now ?? new Date(), stations);
    });
}

const PERSON = { select: { displayName: true, username: true } };
const nameOf = (person) => (person ? person.displayName || person.username || null : null);

/** Every station in use (or only `only`), the one nobody spoke about longest first. */
async function listStations(prisma, { businessProfileId, only = null, now = new Date() }) {
    await mustSellFuel(prisma, businessProfileId);
    const stations = await prisma.businessLocation.findMany({
        where: { businessProfileId, isActive: true, ...(only ? { id: { in: only } } : {}) },
        select: { id: true, label: true, address: true, city: true, fuelBoard: { include: { saidBy: PERSON, pricedBy: PERSON } } },
        orderBy: [{ isPrimary: 'desc' }, { createdAt: 'asc' }],
    });
    const oldest = (s) => (s.fuelBoard.length ? Math.min(...s.fuelBoard.map((row) => row.saidAt.getTime())) : 0);
    return {
        freshHours: FRESH_HOURS,
        grades: GRADES,
        stations: stations.map((s) => ({ s, at: oldest(s) })).sort((a, b) => a.at - b.at).map(({ s: { fuelBoard, ...station } }) => ({
            ...station,
            // The last word too, however old: it is what "still right" repeats.
            board: inOrder(fuelBoard).map((row) => ({ ...lineOf(row, now), isAvailable: row.isAvailable, saidBy: nameOf(row.saidBy), pricedBy: nameOf(row.pricedBy) })),
        })),
    };
}

const oneStation = async (prisma, businessProfileId, locationId, now) => (
    (await listStations(prisma, { businessProfileId, only: [locationId], now })).stations[0]
);

/**
 * There is some, or it is finished; and the price when it was given (null takes
 * it off). A price alone changes only the price: it says nothing about stock.
 */
async function sayGrade(prisma, input) {
    const { businessProfileId, locationId, grade, body, actor } = input;
    const id = gradeOf(grade);
    const { isAvailable, priceGhs } = body || {};
    const priceOnly = isAvailable === undefined && priceGhs !== undefined;
    if (!priceOnly && typeof isAvailable !== 'boolean') throw refusal(400, 'AVAILABLE_REQUIRED', 'Say whether the station has it.');
    const price = priceGhs == null ? priceGhs : priceOf(priceGhs);
    return editBoard(prisma, input, false, async (tx, record, now) => {
        const priced = price === undefined ? {}
            : price === null ? { priceGhs: null, pricedAt: null, pricedById: null }
                : { priceGhs: price, pricedAt: now, pricedById: actor.id };
        if (priceOnly) {
            const { count } = await tx.fuelBoardEntry.updateMany({ where: { locationId, grade: id }, data: priced });
            if (!count) throw refusal(400, 'AVAILABLE_REQUIRED', 'Say first whether the station has it.');
        } else {
            const said = { isAvailable, saidAt: now, saidById: actor.id, ...priced };
            await tx.fuelBoardEntry.upsert({
                where: { locationId_grade: { locationId, grade: id } },
                create: { locationId, grade: id, ...said },
                update: said,
            });
        }
        await record('FUEL_BOARD_CHANGED', {
            grade: id, ...(priceOnly ? {} : { isAvailable }), ...(price === undefined ? {} : { priceGhs: price }),
        });
        return { station: await oneStation(tx, businessProfileId, locationId, now) };
    });
}

/** This station does not sell it any more: the line goes, it is not "finished". */
async function dropGrade(prisma, input) {
    const { businessProfileId, locationId, grade } = input;
    const id = gradeOf(grade);
    return editBoard(prisma, input, false, async (tx, record, now) => {
        const gone = await tx.fuelBoardEntry.deleteMany({ where: { locationId, grade: id } });
        if (gone.count) await record('FUEL_BOARD_GRADE_REMOVED', { grade: id });
        return { station: await oneStation(tx, businessProfileId, locationId, now) };
    });
}

/** "Everything is still right": the same board, with the time of now. */
async function stillRight(prisma, input) {
    const { businessProfileId, locationId, body, actor } = input;
    const expected = body?.expectedBoard;
    const changed = () => refusal(409, 'BOARD_CHANGED', 'The board changed. Check the latest prices and availability before confirming.');
    // Older clients omit the snapshot. A supplied snapshot must cover each
    // listed grade exactly once, including sold-out grades and missing prices.
    const snapshot = new Map();
    if (expected !== undefined) {
        if (!Array.isArray(expected) || !expected.length || expected.length > GRADE_IDS.length) throw changed();
        for (const line of expected) {
            if (!GRADE_IDS.includes(line?.grade) || snapshot.has(line.grade) ||
                typeof line.isAvailable !== 'boolean' || (line.priceGhs !== null && typeof line.priceGhs !== 'string')) {
                throw changed();
            }
            snapshot.set(line.grade, line);
        }
    }
    try {
        return await editBoard(prisma, input, false, async (tx, record, now) => {
            if (expected !== undefined) {
                const current = await tx.fuelBoardEntry.findMany({ where: { locationId },
                    select: { grade: true, isAvailable: true, priceGhs: true } });
                if (current.length !== snapshot.size || current.some(row => {
                    const reviewed = snapshot.get(row.grade);
                    const price = row.priceGhs === null ? null : row.priceGhs.toFixed(2);
                    return !reviewed || reviewed.isAvailable !== row.isAvailable || reviewed.priceGhs !== price;
                })) throw changed();
            }
            const said = await tx.fuelBoardEntry.updateMany({ where: { locationId }, data: { saidAt: now, saidById: actor.id } });
            if (!said.count) throw refusal(409, 'BOARD_EMPTY', 'Say first which fuel this station has.');
            await tx.fuelBoardEntry.updateMany({ where: { locationId, priceGhs: { not: null } }, data: { pricedAt: now, pricedById: actor.id } });
            await record('FUEL_BOARD_CONFIRMED', { grades: said.count });
            return { station: await oneStation(tx, businessProfileId, locationId, now) };
        });
    } catch (error) {
        if (error.code === 'P2034') throw changed();
        throw error;
    }
}

/** One new price at every station that sells it. Whether there is any stays as it was said. */
async function priceEverywhere(prisma, input) {
    const { businessProfileId, grade, body, actor } = input;
    const id = gradeOf(grade);
    const priceGhs = priceOf((body || {}).priceGhs);
    const expected = body.expectedStationIds;
    if (expected !== undefined && (!Array.isArray(expected) || !expected.length
        || expected.some((station) => typeof station !== 'string' || !station.trim() || station !== station.trim())
        || new Set(expected).size !== expected.length)) {
        throw refusal(400, 'STATION_SET_INVALID', 'Choose the stations again.');
    }
    const changed = () => refusal(409, 'STATION_SET_CHANGED', 'The stations changed. Reopen the board and check the stations before saving.');
    try {
        return await editBoard(prisma, input, true, async (tx, record, now, stations) => {
            const where = { grade: id, locationId: { in: stations.map(s => s.id) } };
            // Legacy clients update the current sellers. Reviewed edits must
            // still match every seller in the original set, including sold out.
            if (expected !== undefined) {
                const rows = await tx.fuelBoardEntry.findMany({ where, select: { locationId: true } });
                const current = new Set(rows.map(row => row.locationId));
                if (current.size !== expected.length || expected.some(station => !current.has(station))) throw changed();
            }
            const { count } = await tx.fuelBoardEntry.updateMany({
                where, data: { priceGhs, pricedAt: now, pricedById: actor.id },
            });
            if (expected !== undefined && count !== expected.length) throw changed();
            if (!count) throw refusal(409, 'NOBODY_SELLS_IT', 'None of your stations has said it sells this yet.');
            await record('FUEL_PRICE_CHANGED_EVERYWHERE', { grade: id, priceGhs, stations: count });
            return { changed: count, ...(await listStations(tx, { businessProfileId, now })) };
        });
    } catch (err) {
        if (err.code === 'P2034') throw changed();
        throw err;
    }
}

module.exports = { gradeOf, GRADES, FRESH_HOURS, MAX_PRICE_GHS, publicBoards, listStations, sayGrade, dropGrade, stillRight, priceEverywhere };
