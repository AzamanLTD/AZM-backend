// services/businessOS/vehicleService.js
// =============================================================================
// A vehicle: adding it, correcting it, taking it off the road, and the one
// answer its page needs. Every route that saves a vehicle comes through here,
// so a plate, a year and a number of seats are checked the same way.
//
//   • A field left out stays as it is. A field sent empty is emptied.
//   • One plate belongs to one vehicle that is on the road, per business.
//   • With a seat map, the map decides how many seats there are.
//   • Two people editing: whoever saves an older page is told, and gets the
//     vehicle as it is now.
// =============================================================================
'use strict';

const { bookableSeats, CLOSED_TRIP_STATUSES, ACTIVE_BOOKING_STATUSES } = require('../transitSeatLayout');
const { cleanImageUrls } = require('../productMedia');
const { refusal, comingTrips } = require('./rideTrips');
const { paperView, PAPER_SELECT } = require('./vehiclePapers');

const MAX_SEATS = 100;
const MAX_PICTURES = 10;
const OPEN_REPAIR = ['SCHEDULED', 'IN_PROGRESS', 'OVERDUE'];
const TEXTS = {
    make: ['The make', 100], model: ['The model', 100], color: ['The colour', 50],
    driverName: ['The driver\'s name', 100], driverPhone: ['The driver\'s phone', 20],
};

const has = (body, key) => body[key] !== undefined;
const empty = (value) => value === null || (typeof value === 'string' && !value.trim());

function text(value, [said, limit]) {
    if (empty(value)) return null;
    if (typeof value !== 'string') throw refusal(400, 'VEHICLE_FIELD_INVALID', `${said} is not valid.`);
    const clean = value.trim().replace(/\s+/g, ' ');
    if (clean.length > limit) throw refusal(400, 'VEHICLE_FIELD_INVALID', `${said} can have at most ${limit} letters.`);
    return clean;
}

function whole(value, low, high, code, message) {
    const n = typeof value === 'string' && /^\d{1,6}$/.test(value.trim()) ? Number(value) : value;
    if (!Number.isInteger(n) || n < low || n > high) throw refusal(400, code, message);
    return n;
}

function plate(value) {
    const clean = String(value).trim().toUpperCase().replace(/\s+/g, ' ');
    if (typeof value !== 'string' || !/^[A-Z0-9][A-Z0-9 .\-/]{1,18}[A-Z0-9]$/.test(clean)) {
        throw refusal(400, 'PLATE_INVALID', 'Type the number plate, for example GT 1234-24.');
    }
    return clean;
}
// GT-1234-24, "GT 1234 24" and gt123424 are one plate.
const samePlate = (value) => String(value || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

function pictures(value, stored) {
    if (value === null) return [];
    try {
        return [...new Set(cleanImageUrls(value, { stored }))];
    } catch (err) {
        throw refusal(400, 'PICTURES_INVALID', /max/.test(err.message)
            ? `A vehicle can have at most ${MAX_PICTURES} pictures.` : 'One of the pictures could not be used. Add it again.');
    }
}
const picturesOf = (vehicle) => (Array.isArray(vehicle.imageUrls) && vehicle.imageUrls.length
    ? vehicle.imageUrls : [vehicle.imageUrl].filter(Boolean));

/**
 * What may be saved from `body`. `current` is the saved vehicle, or null when
 * one is added. Throws a refusal in plain words.
 */
function cleanVehicle(body, current = null, now = new Date()) {
    const data = {};
    if (has(body, 'type') || !current) {
        const type = String(body.type || (current ? '' : 'CAR')).trim().toUpperCase();
        if (!/^[A-Z][A-Z _-]{1,29}$/.test(type)) throw refusal(400, 'VEHICLE_TYPE_INVALID', 'Choose what kind of vehicle it is.');
        data.type = type;
    }
    for (const [key, rule] of Object.entries(TEXTS)) if (has(body, key)) data[key] = text(body[key], rule);

    if (has(body, 'year')) {
        const latest = now.getUTCFullYear() + 1;
        data.year = empty(body.year) ? null
            : whole(body.year, 1950, latest, 'YEAR_INVALID', `The year must be between 1950 and ${latest}.`);
    }

    if (has(body, 'licensePlate') && !empty(body.licensePlate)) data.licensePlate = plate(body.licensePlate);
    // A vehicle saved long ago without a plate can still be corrected.
    else if (!current || (has(body, 'licensePlate') && current.licensePlate)) throw refusal(400, 'PLATE_REQUIRED', 'Type the number plate.');

    if (has(body, 'capacity') || !current) {
        data.capacity = whole(body.capacity, 1, MAX_SEATS, 'SEATS_INVALID', `The number of seats must be between 1 and ${MAX_SEATS}.`);
    }

    const stored = new Set(current ? [...picturesOf(current), current.imageUrl, current.driverPhotoUrl].filter(Boolean) : []);
    if (has(body, 'imageUrls')) {
        data.imageUrls = pictures(body.imageUrls, stored);
        data.imageUrl = data.imageUrls[0] || null;
    } else if (has(body, 'imageUrl')) {
        // One address, from a page that knows only the main picture: it takes
        // the first place, the others stay.
        const first = empty(body.imageUrl) ? [] : pictures([body.imageUrl], stored);
        const rest = current ? picturesOf(current).slice(1) : [];
        data.imageUrls = [...new Set([...first, ...rest])].slice(0, MAX_PICTURES);
        data.imageUrl = data.imageUrls[0] || null;
    }
    if (has(body, 'driverPhotoUrl')) data.driverPhotoUrl = empty(body.driverPhotoUrl) ? null : pictures([body.driverPhotoUrl], stored)[0];
    return data;
}

// Two saves for one business stand in line here, so the second sees the
// plate the first one took.
const lockPlates = (tx, businessProfileId) => tx.$queryRawUnsafe(
    'SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtext($1))', `vehicle_plates:${businessProfileId}`,
);

async function plateIsFree(tx, { businessProfileId, licensePlate, exceptId = null }) {
    if (!licensePlate) return;
    const others = await tx.transitVehicle.findMany({
        where: { businessProfileId, isActive: true, licensePlate: { not: null }, ...(exceptId ? { id: { not: exceptId } } : {}) },
        select: { id: true, licensePlate: true },
    });
    const taken = others.find((v) => samePlate(v.licensePlate) === samePlate(licensePlate));
    if (taken) throw refusal(409, 'PLATE_TAKEN', `You already have a vehicle with the plate ${taken.licensePlate}.`, { vehicleId: taken.id });
}

const vehicleView = ({ seatMap, papers, maintenances, ...row }) => {
    void seatMap; void papers; void maintenances;
    return { ...row, imageUrls: picturesOf(row) };
};

async function createVehicle(prisma, { businessProfileId, body = {} }) {
    const data = cleanVehicle(body);
    return vehicleView(await prisma.$transaction(async (tx) => {
        await lockPlates(tx, businessProfileId);
        await plateIsFree(tx, { businessProfileId, licensePlate: data.licensePlate });
        return tx.transitVehicle.create({ data: { ...data, businessProfileId, isActive: true } });
    }));
}

const notFound = () => refusal(404, 'VEHICLE_NOT_FOUND', 'Vehicle not found.');

function checkVersion(vehicle, body, required) {
    const sent = body.expectedUpdatedAt;
    if (sent === undefined || sent === null) {
        if (!required) return;
        throw refusal(400, 'VERSION_REQUIRED', 'Open the vehicle again before saving.');
    }
    if (new Date(sent).getTime() !== new Date(vehicle.updatedAt).getTime()) {
        throw refusal(409, 'VEHICLE_CHANGED', 'Somebody else changed this vehicle meanwhile. Look at it again before saving.', { vehicle: vehicleView(vehicle) });
    }
}

async function changeSeats(tx, vehicle, data) {
    if (vehicle.seatMap) {
        const drawn = bookableSeats(vehicle.seatMap.layout).length;
        // A page that sends every field sends back the number it was shown.
        if (data.capacity !== drawn && data.capacity !== vehicle.capacity) {
            throw refusal(409, 'SEAT_MAP_DECIDES', `The seat map has ${drawn} seats. Change the seat map to change the number of seats.`, { seats: drawn });
        }
        data.capacity = drawn;
        return;
    }
    if (data.capacity === vehicle.capacity) return;
    const trips = await tx.transitTrip.findMany({
        where: { vehicleId: vehicle.id, status: { notIn: CLOSED_TRIP_STATUSES } }, select: { id: true },
    });
    for (const trip of trips) {
        const taken = await tx.transitBookingSeat.count({ where: { tripId: trip.id, booking: { status: { in: ACTIVE_BOOKING_STATUSES } } } });
        if (taken > data.capacity) {
            throw refusal(409, 'SEATS_BELOW_SOLD', `${taken} seats are already taken on a coming trip. The vehicle cannot have fewer.`, { seatsTaken: taken });
        }
        await tx.transitTrip.update({ where: { id: trip.id }, data: { availableSeats: data.capacity - taken } });
    }
}

/**
 * Correct a saved vehicle. `expectedUpdatedAt` in the body is the updatedAt
 * of the page being saved; `versionRequired` refuses a save without it.
 */
async function updateVehicle(prisma, { businessProfileId, vehicleId, body = {}, versionRequired = false }) {
    return vehicleView(await prisma.$transaction(async (tx) => {
        const own = { id: String(vehicleId), businessProfileId };
        if (!(await tx.transitVehicle.findFirst({ where: own, select: { id: true } }))) throw notFound();
        await lockPlates(tx, businessProfileId);
        // The same order as a seat-map save (transitSeatLayout): trips, map,
        // vehicle. No seat is sold while the number of seats changes.
        if (has(body, 'capacity')) {
            await tx.$queryRawUnsafe('SELECT "id" FROM "TransitTrip" WHERE "vehicleId" = $1 ORDER BY "id" FOR UPDATE', own.id);
            await tx.$queryRawUnsafe('SELECT "id" FROM "TransitSeatMap" WHERE "vehicleId" = $1 FOR UPDATE', own.id);
        }
        await tx.$queryRawUnsafe('SELECT "id" FROM "TransitVehicle" WHERE "id" = $1 FOR NO KEY UPDATE', own.id);
        const vehicle = await tx.transitVehicle.findFirst({ where: own, include: { seatMap: { select: { layout: true } } } });
        if (!vehicle) throw notFound();
        checkVersion(vehicle, body, versionRequired);
        const data = cleanVehicle(body, vehicle);
        if (typeof body.isActive === 'boolean') data.isActive = body.isActive;

        const onRoad = data.isActive ?? vehicle.isActive;
        if (onRoad && (!vehicle.isActive || (data.licensePlate && samePlate(data.licensePlate) !== samePlate(vehicle.licensePlate)))) {
            await plateIsFree(tx, { businessProfileId, licensePlate: data.licensePlate ?? vehicle.licensePlate, exceptId: vehicle.id });
        }
        if (data.capacity !== undefined) await changeSeats(tx, vehicle, data);
        return tx.transitVehicle.update({ where: { id: vehicle.id }, data });
    }));
}

/**
 * Off the road, or back on. Nothing is cancelled or hidden: the answer has the
 * coming trips with passengers, and the owner moves them to another vehicle,
 * cancels them, or keeps them.
 */
async function setOnRoad(prisma, { businessProfileId, vehicleId, onRoad, now = new Date() }) {
    const vehicle = await prisma.$transaction(async (tx) => {
        const own = { id: String(vehicleId), businessProfileId };
        await lockPlates(tx, businessProfileId);
        await tx.$queryRawUnsafe('SELECT "id" FROM "TransitVehicle" WHERE "id" = $1 AND "businessProfileId" = $2 FOR NO KEY UPDATE', own.id, businessProfileId);
        const found = await tx.transitVehicle.findFirst({ where: own });
        if (!found) throw notFound();
        if (found.isActive === onRoad) return found;
        if (onRoad) await plateIsFree(tx, { businessProfileId, licensePlate: found.licensePlate, exceptId: found.id });
        return tx.transitVehicle.update({ where: { id: found.id }, data: { isActive: onRoad } });
    });
    const trips = onRoad ? [] : await comingTrips(prisma, { businessProfileId, vehicleId: vehicle.id, now });
    const taken = (trip) => trip.seatsSold + trip.seatsReserved > 0;
    return {
        vehicle: vehicleView(vehicle),
        comingTrips: trips.filter(taken),
        // Coming trips without a passenger. Search stops showing them.
        emptyTrips: trips.filter((trip) => !taken(trip)).length,
    };
}

// ── What needs attention ─────────────────────────────────────────────────────

const REPAIR_SELECT = {
    id: true, type: true, status: true, description: true, scheduledDate: true, workshopAt: true, workshopBackAt: true, serviceProvider: true,
    repairEvents: { orderBy: { revision: 'desc' }, take: 1, select: { action: true, amountGhs: true } },
};

const STEP = { QUOTE: 'QUOTED', APPROVE: 'APPROVED', DECLINE: 'DECLINED', COMPLETE: 'COMPLETED' };
const repairView = (row) => {
    const last = (row.repairEvents || [])[0] || null;
    return {
        id: row.id,
        type: row.type,
        status: row.status,
        description: row.description,
        plannedFor: row.scheduledDate,
        serviceProvider: row.serviceProvider || null,
        atWorkshop: Boolean(row.workshopAt && !row.workshopBackAt && row.status !== 'COMPLETED'),
        workshopAt: row.workshopAt || null,
        workshopBackAt: row.workshopBackAt || null,
        // OPEN, QUOTED (waits for the owner), APPROVED or DECLINED.
        journal: last ? STEP[last.action] : 'OPEN',
        quoteGhs: last && last.action === 'QUOTE' && last.amountGhs !== null ? last.amountGhs.toFixed(2) : null,
    };
};

/** Lines for the vehicle's page and the list, worst first. [{ kind, text, ... }] */
function attentionOf(vehicle, { papers, repairs, now = new Date() }) {
    const lines = [];
    if (!vehicle.isActive) lines.push({ kind: 'OFF_ROAD', text: 'Off the road' });
    for (const p of papers.filter((x) => x.state === 'ENDED')) lines.push({ kind: 'PAPER_ENDED', text: `${p.name} has ended`, paperId: p.id });
    for (const p of papers.filter((x) => x.state === 'SOON')) {
        const when = p.daysLeft === 0 ? 'ends today' : p.daysLeft === 1 ? 'ends tomorrow' : `ends in ${p.daysLeft} days`;
        lines.push({ kind: 'PAPER_ENDING', text: `${p.name} ${when}`, paperId: p.id });
    }
    for (const r of repairs) {
        if (r.journal === 'QUOTED') lines.push({ kind: 'REPAIR_QUOTE', text: 'A repair price waits for the owner', repairId: r.id });
        if (r.atWorkshop) lines.push({ kind: 'AT_WORKSHOP', text: 'At the workshop', repairId: r.id });
        else if (r.journal === 'OPEN' && !r.workshopBackAt && new Date(r.plannedFor) < now) lines.push({ kind: 'REPAIR_LATE', text: 'A service is late', repairId: r.id });
    }
    if (vehicle.seatMap === null) lines.push({ kind: 'NO_SEAT_MAP', text: 'Draw the seats so passengers can book' });
    return lines;
}

/** Everything the vehicle's page shows, in one answer. */
async function vehiclePage(prisma, { businessProfileId, vehicleId, now = new Date() }) {
    const vehicle = await prisma.transitVehicle.findFirst({
        where: { id: String(vehicleId), businessProfileId },
        include: {
            seatMap: { select: { layout: true, rows: true, cols: true, updatedAt: true } },
            papers: { select: PAPER_SELECT, orderBy: { endsOn: 'asc' } },
            maintenances: { where: { status: { in: OPEN_REPAIR } }, orderBy: { scheduledDate: 'asc' }, select: REPAIR_SELECT },
        },
    });
    if (!vehicle) throw notFound();
    const papers = vehicle.papers.map((p) => paperView(p, now));
    const repairs = vehicle.maintenances.map(repairView);
    return {
        vehicle: vehicleView(vehicle),
        seats: {
            total: vehicle.seatMap ? bookableSeats(vehicle.seatMap.layout).length : vehicle.capacity,
            decidedByMap: Boolean(vehicle.seatMap),
            map: vehicle.seatMap,
        },
        usualDriver: vehicle.driverName || vehicle.driverPhone
            ? { name: vehicle.driverName, phone: vehicle.driverPhone, photoUrl: vehicle.driverPhotoUrl } : null,
        comingTrips: await comingTrips(prisma, { businessProfileId, vehicleId: vehicle.id, now, take: 20 }),
        repairs,
        papers,
        attention: attentionOf(vehicle, { papers, repairs, now }),
    };
}

module.exports = { createVehicle, updateVehicle, setOnRoad, vehiclePage, vehicleView, attentionOf, repairView, picturesOf, REPAIR_SELECT, OPEN_REPAIR };
