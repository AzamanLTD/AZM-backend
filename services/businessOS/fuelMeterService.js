'use strict';

// A manual volume report cannot authorise a pump, sale or payment.
const { Prisma } = require('@prisma/client');
const { refusal } = require('./rideTrips');
const { gradeOf, stationOf } = require('./fuelBoardService');
const { logBusinessAudit } = require('../../utils/businessAudit');

function quantity(raw) {
    if (typeof raw !== 'string' || !/^\d{1,9}(?:\.\d{1,3})?$/.test(raw)) {
        throw refusal(400, 'BAD_READING', 'Use up to nine digits and three decimal places.');
    }
    return new Prisma.Decimal(raw);
}
function meterOf(raw) {
    const meter = typeof raw === 'string' ? raw.trim().replace(/ +/g, ' ') : '';
    if (!/^[a-zA-Z0-9 ._-]{1,24}$/.test(meter) || !/[a-zA-Z0-9]/.test(meter)) {
        throw refusal(400, 'BAD_METER', 'Enter the meter label using up to 24 characters.');
    }
    return meter.toUpperCase();
}

function view(row) {
    return {
        id: row.id, locationId: row.locationId, grade: row.grade, meter: row.meter,
        opening: row.opening.toFixed(3), closing: row.closing?.toFixed(3) ?? null,
        openedAt: row.openedAt, closedAt: row.closedAt,
        dispensed: row.closing?.minus(row.opening).toFixed(3) ?? null,
        priceGhs: row.priceGhs?.toFixed(2) ?? null,
    };
}

async function history(db, { businessProfileId, locationId, grade }) {
    await stationOf(db, businessProfileId, locationId);
    const filter = { locationId, grade: gradeOf(grade) };
    // A concurrent close must never appear in both lists.
    const [active, closed] = await db.$transaction([
        db.fuelMeterReading.findMany({ where: { ...filter, closedAt: null }, orderBy: { meter: 'asc' } }),
        db.fuelMeterReading.findMany({ where: { ...filter, closedAt: { not: null } },
            orderBy: [{ closedAt: 'desc' }, { id: 'desc' }], take: 30 }),
    ], { isolationLevel: 'RepeatableRead' });
    return { readings: [...active, ...closed].map(view) };
}

const conflict = () => refusal(409, 'READING_CHANGED', 'Readings changed. Refresh and check the meter again.');

async function record(db, input, closing) {
    const { locationId, businessProfileId, body, actor, ipAddress, readingId } = input;
    const grade = gradeOf(input.grade);
    const key = body.requestId;
    if (typeof key !== 'string' || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(key)) {
        throw refusal(400, 'REQUEST_ID_REQUIRED', 'Give this reading a valid request ID.');
    }
    const requestId = key.toLowerCase();
    const meter = closing ? null : meterOf(body.meter);
    const opening = quantity(closing ? body.expectedOpening : body.opening);
    const end = closing ? quantity(body.closing) : null;
    if (end?.lt(opening)) throw refusal(400, 'LOW_READING', 'Closing cannot be below opening.');
    const result = await db.$transaction(async tx => {
        // Serialize even the first opening, when there is no meter row to lock.
        const station = await tx.$queryRaw`SELECT id FROM "BusinessLocation"
            WHERE id = ${locationId} AND "businessProfileId" = ${businessProfileId} AND "isActive" FOR UPDATE`;
        if (!station.length) throw refusal(404, 'STATION_NOT_FOUND', 'That station was not found.');
        await stationOf(tx, businessProfileId, locationId);
        const existing = await tx.fuelMeterReading.findFirst({ where: {
            locationId, OR: [{ openRequestId: requestId }, { closeRequestId: requestId }],
        } });
        if (existing) {
            const same = closing
                ? existing.id === readingId && existing.closeRequestId === requestId &&
                    existing.closedById === actor.id && existing.closing?.eq(end)
                : existing.openRequestId === requestId && existing.openedById === actor.id && existing.meter === meter;
            if (!same || existing.grade !== grade || !existing.opening.eq(opening)) throw conflict();
            return { reading: view(existing), repeated: true };
        }
        if (closing) {
            const row = await tx.fuelMeterReading.findFirst({ where: { id: readingId, locationId, grade } });
            if (!row) throw refusal(404, 'READING_NOT_FOUND', 'That reading was not found.');
            if (row.closedAt || !row.opening.eq(opening)) throw conflict();
            const updated = await tx.fuelMeterReading.update({ where: { id: row.id }, data: {
                closing: end, closedAt: new Date(), closedById: actor.id, closeRequestId: requestId,
            } });
            return { reading: view(updated) };
        }
        const entry = await tx.fuelBoardEntry.findUnique({ where: { locationId_grade: { locationId, grade } } });
        if (!entry) throw refusal(409, 'GRADE_NOT_LISTED', 'Add this grade before opening a meter.');
        const where = { locationId, grade, meter };
        const active = await tx.fuelMeterReading.findFirst({ where: { ...where, closedAt: null } });
        if (active) throw conflict();
        const previous = await tx.fuelMeterReading.aggregate({ where, _max: { closing: true } });
        if (previous._max.closing?.gt(opening)) {
            throw refusal(409, 'METER_REWIND', 'Opening is below the last close. Check the meter and grade.');
        }
        const row = await tx.fuelMeterReading.create({ data: {
            ...where, opening, priceGhs: entry.priceGhs, openedById: actor.id, openRequestId: requestId,
        } });
        return { reading: view(row) };
    });
    if (!result.repeated) {
        await logBusinessAudit(db, {
            businessProfileId, actorId: actor.id, actorName: actor.username, ipAddress,
            action: closing ? 'FUEL_METER_CLOSED' : 'FUEL_METER_OPENED',
            targetType: 'BUSINESS_LOCATION', targetId: locationId,
            metadata: { grade, meter: result.reading.meter, readingId: result.reading.id },
        });
    }
    return result;
}

module.exports = { history, open: (db, input) => record(db, input, false), close: (db, input) => record(db, input, true) };
