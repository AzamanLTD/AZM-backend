// services/hotelWalkIn.js
// =============================================================================
// A guest who walks in and takes a room now.
//
// The stay runs like any booking, from today's date to the check-out date
// (midnight to midnight, UTC, which is Ghana time): one night leaves tomorrow
// night free for whoever booked it. When they really arrived is checkedInAt.
// A guest who takes the room for the day (stay: 'DAY') has it from now, or from
// the hotel's first hour when that is later, until its last hour.
//
// The guest is an Azaman account (customerId), or, for a traveller without
// one, a name and if they give it a phone number, as a walk-in table keeps a
// label. A guest without an account pays at the desk.
// =============================================================================
'use strict';

const { Prisma } = require('@prisma/client');
const { newBillNumber } = require('./billNumber');
const roomAvailability = require('./hotelRoomAvailability');
const { startOfUtcDay, addUtcDays, parseGhsRate, findNightlyRates, nightlyGhsTotal } = require('./hotelPricingService');
const { DAY_STAY_SETTINGS, asksForDay, readDayStay, dayPriceOf } = require('./hotelDayStay');
const { dayText, timeWords } = require('./reservationView');
const { normalizePhone } = require('./transitCounterSaleService');

const MAX_NIGHTS = 60;
const MAX_NAME = 100;
const fail = (statusCode, code, message) => Object.assign(new Error(message), { statusCode, httpStatus: statusCode, code });

/** Who is at the desk: { customerId } or { guestName, guestPhone }. */
function readGuest({ customerId, guestName, guestPhone, phone }) {
    if (customerId != null && customerId !== '') {
        const id = Number(customerId);
        if (!Number.isInteger(id) || id <= 0) throw fail(400, 'CUSTOMER_NOT_FOUND', 'Customer not found.');
        return { customerId: id };
    }
    const name = typeof guestName === 'string' ? guestName.replace(/\s+/g, ' ').trim() : '';
    if (!name) throw fail(400, 'GUEST_REQUIRED', 'Say who the guest is: their Azaman account, or their name.');
    if (name.length > MAX_NAME) throw fail(400, 'NAME_TOO_LONG', `Keep the name under ${MAX_NAME} characters.`);
    const given = guestPhone ?? phone;
    const tidy = given == null || given === '' ? null : normalizePhone(String(given));
    if (given && !tidy) throw fail(400, 'INVALID_PHONE', 'That phone number does not look right. Check it, or leave it empty.');
    return { customerId: null, guestName: name, guestPhone: tidy };
}

function readWhole(value, fallback, { min, max }, code, words) {
    if (value === undefined || value === null || value === '') return fallback;
    const n = Number(value);
    if (!Number.isInteger(n) || n < min || n > max) throw fail(400, code, words);
    return n;
}

/** The hours a guest at the desk gets today, at least a minute of them. */
async function hoursFromNow(prisma, businessProfileId, now) {
    const business = await prisma.businessProfile.findUnique({ where: { id: businessProfileId }, select: DAY_STAY_SETTINGS });
    const { start, end } = readDayStay(business, dayText(now), { now, lastCallMs: 60000 });
    const minute = new Date(Math.floor(now.getTime() / 60000) * 60000);
    return { start: minute > start ? minute : start, end };
}

async function createWalkIn(prisma, businessProfileId, body, { actorId = null, now = new Date() } = {}) {
    const { roomId, depositUsdc, depositGhs, phone, notes } = body;
    const deposit = parseGhsRate(depositGhs, 'depositGhs') || null;
    if (!businessProfileId) throw new Error('Business profile context is required.');
    const guest = readGuest(body);
    const reviewed = body.expectedTotalGhs !== undefined || body.expectedArrivalDay !== undefined;
    const stale = () => fail(409, 'WALK_IN_CHANGED', 'The date, room or price changed. Review the room again.');
    const expected = parseGhsRate(body.expectedTotalGhs, 'expectedTotalGhs');
    if (reviewed && (!expected || body.expectedArrivalDay !== dayText(now))) throw stale();
    const dayStay = asksForDay(body.stay);
    const nights = readWhole(body.nights, 1, { min: 1, max: MAX_NIGHTS }, 'INVALID_NIGHTS', `Say how many nights, from 1 to ${MAX_NIGHTS}.`);
    const people = readWhole(body.partySize ?? body.guests, null, { min: 1, max: 50 }, 'INVALID_GUESTS', 'Say how many guests.');

    const [room, customer] = await Promise.all([
        prisma.hotelRoom.findFirst({ where: { id: String(roomId || ''), businessProfileId } }),
        guest.customerId ? prisma.user.findUnique({ where: { id: guest.customerId }, select: { id: true } }) : null,
    ]);
    if (!room) throw fail(404, 'ROOM_NOT_FOUND', 'Room not found');
    if (guest.customerId && !customer) throw fail(404, 'CUSTOMER_NOT_FOUND', 'Customer not found.');
    // The guest moves in now, so the room must be ready now: not occupied,
    // not being cleaned, not out of service.
    if (room.status !== 'AVAILABLE') throw fail(409, 'ROOM_NOT_READY', 'Room is not available: it is not ready for a guest now.');

    const today = startOfUtcDay(now);
    const { start, end } = dayStay ? await hoursFromNow(prisma, businessProfileId, now) : { start: today, end: addUtcDays(today, nights) };
    // The friendly answer. Under a race the capacity trigger decides about the
    // nights, and the claim below about the room.
    const block = await roomAvailability.findBlock(prisma, room.id, start, end);
    if (block) throw fail(409, 'BLOCKED', `Room is closed ${dayStay ? 'today' : 'for part of those nights'}${block.reason ? ` (${block.reason})` : ''}.`);
    const booked = await roomAvailability.findOverlappingStay(prisma, { businessProfileId, roomId: room.id, start, end, dayStay });
    if (booked) throw fail(409, 'BOOKED', `Room is booked by another guest ${dayStay ? 'today before the day stay ends' : 'for part of those nights'}.`);
    if (people && people > room.capacity) throw fail(409, 'TOO_SMALL', roomAvailability.REASON_WORDS.TOO_SMALL);

    // Cedis first: nights with the hotel's cedi rates make a cedi stay. A day
    // stay is the room's day price once.
    const total = dayStay ? dayPriceOf(room) : nightlyGhsTotal(await findNightlyRates(prisma, room, start, end));
    if (reviewed && (!total || !total.equals(expected))) throw stale();
    if (dayStay && !total) throw fail(409, 'NO_PRICE', roomAvailability.reasonText('NO_PRICE', { dayStay }));
    if (deposit && total && total.lt(deposit)) {
        throw fail(400, 'DEPOSIT_TOO_LARGE', `The deposit is more than the stay, which is GH₵ ${total.toFixed(2)}.`);
    }
    const said = [phone && !guest.guestName ? `Phone: ${phone}.` : null, notes || null].filter(Boolean).join(' ').slice(0, 500) || null;

    return prisma.$transaction(async (tx) => {
        await roomAvailability.lockStayCalendar(tx, businessProfileId);
        if (await roomAvailability.findOverlappingStay(tx, { businessProfileId, roomId: room.id, start, end, dayStay })) {
            throw fail(409, 'BOOKED', 'Another guest just booked this room. Please refresh the room list.');
        }
        const reservation = await tx.reservation.create({
            data: {
                reservationRef: await newBillNumber((ref) => tx.reservation.findUnique({ where: { reservationRef: ref }, select: { id: true } })),
                ...(total ? { currency: 'GHS', amountGhs: total } : {}),
                businessProfileId,
                serviceItemId: room.id,
                ...guest,
                ...(people ? { partySize: people } : {}),
                customerNotes: said,
                status: 'CHECKED_IN',
                checkedInAt: now,
                startDatetime: start,
                endDatetime: end,
                dayStay,
                depositUsdc: depositUsdc ? new Prisma.Decimal(depositUsdc) : new Prisma.Decimal(0),
                ...(deposit ? { depositGhs: deposit } : {}),
                amountUsdc: total ? new Prisma.Decimal(0) : new Prisma.Decimal(room.basePriceUsdc).mul(nights),
                metadata: { channel: 'FRONT_DESK', ...(guest.customerId && phone ? { phone } : {}), ...(actorId ? { by: actorId } : {}) },
            },
        });
        // They go in now, so a day stay with hours left today comes first. Asked
        // here because the write above holds the business's booking lock.
        const forTheDay = dayStay ? null : await roomAvailability.dayStayToCome(tx, { businessProfileId, roomId: room.id, except: reservation.id, now });
        if (forTheDay) throw fail(409, 'BOOKED', `Room is let for the day until ${timeWords(forTheDay.endDatetime)}.`);
        // Exactly one walk-in or room move turns the room from AVAILABLE; the
        // other's whole booking is undone.
        const claim = await tx.hotelRoom.updateMany({
            where: { id: room.id, businessProfileId, status: 'AVAILABLE',
                ...(reviewed ? { capacity: room.capacity, roomType: room.roomType } : {}) },
            data: { status: 'OCCUPIED', currentReservationId: reservation.id, checkedInAt: now, checkoutDueAt: end },
        });
        if (claim.count === 0) throw fail(409, 'ROOM_NOT_READY', 'Room is not available');
        if (reviewed) {
            // The transaction now holds the booking and room locks. Reprice
            // using this room and the effective overrides before committing.
            const live = await tx.hotelRoom.findFirst({ where: { id: room.id, businessProfileId } });
            if (!live) throw stale();
            const finalTotal = dayStay ? dayPriceOf(live) : nightlyGhsTotal(await findNightlyRates(tx, live, start, end));
            if (!finalTotal || !finalTotal.equals(expected)) throw stale();
            if (dayStay) {
                const current = await hoursFromNow(tx, businessProfileId, now);
                if (+current.start !== +start || +current.end !== +end) throw stale();
            }
        }
        return reservation;
    });
}

module.exports = { createWalkIn };
