// services/hotelWalkIn.js
// =============================================================================
// A guest who walks in and takes a room now.
//
// The stay runs like any booking, from today's date to the check-out date
// (midnight to midnight, UTC, which is Ghana time): one night leaves tomorrow
// night free for whoever booked it. When they really arrived is checkedInAt.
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

async function createWalkIn(prisma, businessProfileId, body, { actorId = null, now = new Date() } = {}) {
    const { roomId, depositUsdc, depositGhs, phone, notes } = body;
    const deposit = parseGhsRate(depositGhs, 'depositGhs') || null;
    if (!businessProfileId) throw new Error('Business profile context is required.');
    const guest = readGuest(body);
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

    const start = startOfUtcDay(now);
    const end = addUtcDays(start, nights);
    // The friendly answer. Under a race the capacity trigger decides about the
    // nights, and the claim below about the room.
    const block = await roomAvailability.findBlock(prisma, room.id, start, end);
    if (block) throw fail(409, 'BLOCKED', `Room is closed for part of those nights${block.reason ? ` (${block.reason})` : ''}.`);
    const booked = await roomAvailability.findOverlappingStay(prisma, { businessProfileId, roomId: room.id, start, end });
    if (booked) throw fail(409, 'BOOKED', 'Room is booked by another guest for part of those nights.');
    if (people && people > room.capacity) throw fail(409, 'TOO_SMALL', roomAvailability.REASON_WORDS.TOO_SMALL);

    // Cedis first: nights with the hotel's cedi rates make a cedi stay.
    const total = nightlyGhsTotal(await findNightlyRates(prisma, room, start, end));
    if (deposit && total && total.lt(deposit)) {
        throw fail(400, 'DEPOSIT_TOO_LARGE', `The deposit is more than the stay, which is GH₵ ${total.toFixed(2)}.`);
    }
    const said = [phone && !guest.guestName ? `Phone: ${phone}.` : null, notes || null].filter(Boolean).join(' ').slice(0, 500) || null;

    return prisma.$transaction(async (tx) => {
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
                depositUsdc: depositUsdc ? new Prisma.Decimal(depositUsdc) : new Prisma.Decimal(0),
                ...(deposit ? { depositGhs: deposit } : {}),
                amountUsdc: total ? new Prisma.Decimal(0) : new Prisma.Decimal(room.basePriceUsdc).mul(nights),
                metadata: { channel: 'FRONT_DESK', ...(guest.customerId && phone ? { phone } : {}), ...(actorId ? { by: actorId } : {}) },
            },
        });
        // Exactly one walk-in or room move turns the room from AVAILABLE; the
        // other's whole booking is undone.
        const claim = await tx.hotelRoom.updateMany({
            where: { id: room.id, businessProfileId, status: 'AVAILABLE' },
            data: { status: 'OCCUPIED', currentReservationId: reservation.id, checkedInAt: now, checkoutDueAt: end },
        });
        if (claim.count === 0) throw fail(409, 'ROOM_NOT_READY', 'Room is not available');
        return reservation;
    });
}

module.exports = { createWalkIn };
