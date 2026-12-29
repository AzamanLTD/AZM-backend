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
const { logBusinessAudit } = require('../../utils/businessAudit');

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
    const fresh = now.getTime() - new Date(row.saidAt).getTime() <= FRESH_HOURS * HOUR_MS;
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
async function stationOf(prisma, businessProfileId, locationId) {
    await mustSellFuel(prisma, businessProfileId);
    const station = await prisma.businessLocation.findFirst({ where: { id: locationId, businessProfileId, isActive: true }, select: { id: true, label: true } });
    if (!station) throw refusal(404, 'STATION_NOT_FOUND', 'That station was not found.');
    return station;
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
async function sayGrade(prisma, { businessProfileId, locationId, grade, body, actor, ipAddress, now = new Date() }) {
    const id = gradeOf(grade);
    const { isAvailable, priceGhs } = body || {};
    const priceOnly = isAvailable === undefined && priceGhs !== undefined;
    if (!priceOnly && typeof isAvailable !== 'boolean') throw refusal(400, 'AVAILABLE_REQUIRED', 'Say whether the station has it.');
    const priced = priceGhs === undefined ? {}
        : priceGhs === null ? { priceGhs: null, pricedAt: null, pricedById: null }
            : { priceGhs: priceOf(priceGhs), pricedAt: now, pricedById: actor.id };
    const station = await stationOf(prisma, businessProfileId, locationId);
    if (priceOnly) {
        const { count } = await prisma.fuelBoardEntry.updateMany({ where: { locationId, grade: id }, data: priced });
        if (!count) throw refusal(400, 'AVAILABLE_REQUIRED', 'Say first whether the station has it.');
    } else {
        const said = { isAvailable, saidAt: now, saidById: actor.id, ...priced };
        await prisma.fuelBoardEntry.upsert({
            where: { locationId_grade: { locationId, grade: id } },
            create: { locationId, grade: id, ...said },
            update: said,
        });
    }
    await logBusinessAudit(prisma, {
        businessProfileId, actorId: actor.id, actorName: actor.username, action: 'FUEL_BOARD_CHANGED',
        targetType: 'BUSINESS_LOCATION', targetId: locationId, ipAddress,
        metadata: { station: station.label, grade: id, ...(priceOnly ? {} : { isAvailable }), ...(priceGhs === undefined ? {} : { priceGhs: priced.priceGhs }) },
    });
    return { station: await oneStation(prisma, businessProfileId, locationId, now) };
}

/** This station does not sell it any more: the line goes, it is not "finished". */
async function dropGrade(prisma, { businessProfileId, locationId, grade, actor, ipAddress, now = new Date() }) {
    const id = gradeOf(grade);
    const station = await stationOf(prisma, businessProfileId, locationId);
    const gone = await prisma.fuelBoardEntry.deleteMany({ where: { locationId, grade: id } });
    if (gone.count) {
        await logBusinessAudit(prisma, {
            businessProfileId, actorId: actor.id, actorName: actor.username, action: 'FUEL_BOARD_GRADE_REMOVED',
            targetType: 'BUSINESS_LOCATION', targetId: locationId, ipAddress, metadata: { station: station.label, grade: id },
        });
    }
    return { station: await oneStation(prisma, businessProfileId, locationId, now) };
}

/** "Everything is still right": the same board, with the time of now. */
async function stillRight(prisma, { businessProfileId, locationId, body, actor, now = new Date() }) {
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
        return await prisma.$transaction(async tx => {
            await stationOf(tx, businessProfileId, locationId);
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
            return { station: await oneStation(tx, businessProfileId, locationId, now) };
        }, { isolationLevel: 'Serializable' });
    } catch (error) {
        if (error.code === 'P2034') throw changed();
        throw error;
    }
}

/** One new price at every station that sells it. Whether there is any stays as it was said. */
async function priceEverywhere(prisma, { businessProfileId, grade, body, actor, ipAddress, now = new Date() }) {
    const id = gradeOf(grade);
    const priceGhs = priceOf((body || {}).priceGhs);
    const expected = body.expectedStationIds;
    if (expected !== undefined && (!Array.isArray(expected) || !expected.length
        || expected.some((station) => typeof station !== 'string' || !station.trim() || station !== station.trim())
        || new Set(expected).size !== expected.length)) {
        throw refusal(400, 'STATION_SET_INVALID', 'Choose the stations again.');
    }
    const where = { grade: id, location: { businessProfileId, isActive: true } };
    const data = { priceGhs, pricedAt: now, pricedById: actor.id };
    const changed = () => refusal(409, 'STATION_SET_CHANGED', 'The stations changed. Reopen the board and check the stations before saving.');
    const write = async (db) => {
        await mustSellFuel(db, businessProfileId);
        // Older clients request every current seller. New clients send the
        // exact set shown when the editor opened, including out-of-stock rows.
        if (expected === undefined) return db.fuelBoardEntry.updateMany({ where, data });
        const rows = await db.fuelBoardEntry.findMany({ where, select: { locationId: true } });
        const current = new Set(rows.map((row) => row.locationId));
        if (current.size !== expected.length || expected.some((station) => !current.has(station))) throw changed();
        const result = await db.fuelBoardEntry.updateMany({
            where: { ...where, locationId: { in: expected } }, data,
        });
        if (result.count !== expected.length) throw changed();
        return result;
    };
    let count;
    try {
        const result = expected === undefined ? await write(prisma)
            : await prisma.$transaction(write, { isolationLevel: 'Serializable' });
        count = result.count;
    } catch (err) {
        if (err.code === 'P2034') throw changed();
        throw err;
    }
    if (!count) throw refusal(409, 'NOBODY_SELLS_IT', 'None of your stations has said it sells this yet.');
    await logBusinessAudit(prisma, {
        businessProfileId, actorId: actor.id, actorName: actor.username, action: 'FUEL_PRICE_CHANGED_EVERYWHERE',
        targetType: 'BUSINESS', targetId: businessProfileId, ipAddress, metadata: { grade: id, priceGhs, stations: count },
    });
    return { changed: count, ...(await listStations(prisma, { businessProfileId, now })) };
}

module.exports = { gradeOf, stationOf, GRADES, FRESH_HOURS, MAX_PRICE_GHS, publicBoards, listStations, sayGrade, dropGrade, stillRight, priceEverywhere };
