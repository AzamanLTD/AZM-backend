// services/reservationOffers.js
// =============================================================================
// Other dates for a reservation: the business offers them, the guest says yes
// or no. One place for the front desk's route, the portal's and the guest's.
//
//   offer      the business proposes new dates for a request or a booking. A
//              hotel's room must be free for them, and their price (the
//              hotel's own rates) is fixed at that moment, so the guest agrees
//              to what they were shown. While the guest thinks, a request is
//              not closed for want of an answer. A day stay is offered another
//              day, at the hotel's hours and the room's day price.
//   accept     only the guest. The dates, and the price that came with them,
//              become the booking's, and it is confirmed: both sides agreed.
//   decline    the guest: the offer goes. A request waits for the business
//              again, with a fresh window; a confirmed booking stays as it was.
//   takeBack   the business withdraws its offer. It can never accept it.
//
// A booking paid for (in Azaman or to the business directly), or whose payment
// is being looked at, keeps its dates: the price was fixed for them.
// =============================================================================
'use strict';

const { Prisma } = require('@prisma/client');
const { assertDatesMovableTx, MAX_STAY_NIGHTS } = require('./stayPaymentService');
const { stayAcceptDeadline } = require('./bookingExpiryService');
const { startOfUtcDay, findNightlyRates, nightlyGhsTotal } = require('./hotelPricingService');
const { whyNotFree, reasonText } = require('./hotelRoomAvailability');
const { GUEST_LAST_CALL_MS, DAY_STAY_SETTINGS, readDayStay, dayPriceOf } = require('./hotelDayStay');
const { isHotel, nightsBetween, otherDatesOf, dayText } = require('./reservationView');

const HOUR = 60 * 60 * 1000;
const GUEST_ANSWER_HOURS = 24;
const MAX_MESSAGE = 500; // Reservation.counterProposeMessage

const fail = (httpStatus, code, message) => Object.assign(new Error(message), { httpStatus, statusCode: httpStatus, status: httpStatus, code });
const _obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
const notFound = () => fail(404, 'RESERVATION_NOT_FOUND', 'Reservation not found.');

/** The database's own refusal: another booking, a closed room, a room out of service. */
const isCapacityRefusal = (err) => err?.code === 'P2002' || (err?.code === 'P2004' && /reservation_/.test(String(err.message)))
    || /reservation_(capacity_claim|room_\w+)/.test(String(err?.message));

/** The row, held for the rest of the transaction, with what the rules need. */
async function heldReservation(tx, reservationId) {
    const id = String(reservationId || '');
    await tx.$executeRaw`SELECT id FROM "Reservation" WHERE "id" = ${id} FOR UPDATE`;
    const r = await tx.reservation.findUnique({ where: { id } });
    if (!r) return null;
    const business = await tx.businessProfile.findUnique({ where: { id: r.businessProfileId }, select: { id: true, category: true, businessName: true, userId: true, ...DAY_STAY_SETTINGS } });
    return { r, hotel: isHotel(business), business };
}

/** Money already settles the dates. */
async function assertNotPaid(tx, r) {
    // Its refusal, in the shape every route here reads (statusCode as well).
    await assertDatesMovableTx(tx, r.id).catch((err) => { throw err.httpStatus ? fail(err.httpStatus, err.code, err.message) : err; });
    if (_obj(_obj(r.metadata).directPayment).at) {
        throw fail(409, 'PAID_DATES_FIXED', 'This booking is paid, so its dates cannot be moved here. Cancel it, give the money back, and book the new dates.');
    }
    if (tx.outsidePayment && await require('./outsidePayments/record').keepsBooking(tx, 'STAY', r.id)) {
        throw fail(409, 'PAYMENT_BEING_CHECKED', 'The guest sent a proof of payment. Answer that first.');
    }
}

const assertOpen = (r) => {
    if (!['PENDING', 'CONFIRMED'].includes(r.status)) {
        throw fail(409, 'RESERVATION_CLOSED', 'Only a request that waits, or a booking still to come, can get other dates.');
    }
};

/** Hotels: the room must be free for the dates, leaving this booking itself out. */
async function assertRoomFree(tx, r, { start, end }) {
    const room = r.serviceItemId
        ? await tx.hotelRoom.findFirst({ where: { id: r.serviceItemId, businessProfileId: r.businessProfileId } })
        : null;
    if (!room) return null;
    const reason = await whyNotFree(tx, { room, businessProfileId: r.businessProfileId, start, end, dayStay: r.dayStay, except: r.id });
    if (reason) throw fail(409, reason, reasonText(reason, r));
    return room;
}

/** The price of the dates by the hotel's rates, in the booking's own currency. */
async function priceOf(tx, r, room, { start, end }) {
    if (!room) return {};
    if (r.dayStay) {
        const price = dayPriceOf(room);
        if (!price) throw fail(409, 'NO_PRICE', reasonText('NO_PRICE', r));
        return { amountGhs: price.toFixed(2) };
    }
    const nightly = await findNightlyRates(tx, room, start, end);
    if (r.currency === 'GHS') {
        const total = nightlyGhsTotal(nightly);
        if (!total) throw fail(409, 'NO_PRICE', 'Those nights have no price in cedis yet. Set one, then offer the dates.');
        return { amountGhs: total.toFixed(2) };
    }
    const total = nightly.reduce((sum, n) => sum.add(n.priceUsdc), new Prisma.Decimal(0));
    return total.gt(0) ? { amountUsdc: total.toFixed(8) } : {};
}

function readMessage(message) {
    const words = message == null ? '' : String(message).replace(/\s+/g, ' ').trim();
    if (words.length > MAX_MESSAGE) throw fail(400, 'MESSAGE_TOO_LONG', `Keep it under ${MAX_MESSAGE} characters.`);
    return words || null;
}

function readDates({ start, end }, { r, hotel, business, now }) {
    if (r.dayStay) {
        // Another day: `start` as a date, or a moment of that day.
        const day = typeof start === 'string' ? start.slice(0, 10) : start && dayText(start);
        return readDayStay(business, day, { now, lastCallMs: GUEST_LAST_CALL_MS });
    }
    const from = hotel ? startOfUtcDay(start) : new Date(start);
    if (!start || !from || Number.isNaN(from.getTime())) throw fail(400, 'DATES_INVALID', 'Choose the new dates.');
    // Only the start was sent: as long as the booking is now.
    const length = new Date(r.endDatetime) - new Date(r.startDatetime);
    let to;
    if (end) to = hotel ? startOfUtcDay(end) : new Date(end);
    else if (hotel) to = new Date(from.getTime() + Math.max(1, nightsBetween(r.startDatetime, r.endDatetime)) * 24 * HOUR);
    else to = new Date(from.getTime() + length);
    if (!to || Number.isNaN(to.getTime()) || to <= from) throw fail(400, 'DATES_INVALID', hotel ? 'Check-out must be after check-in.' : 'The end must be after the start.');
    if (from < (hotel ? startOfUtcDay(now) : now)) throw fail(400, 'DATES_PAST', 'The new dates cannot be in the past.');
    if (hotel && nightsBetween(from, to) > MAX_STAY_NIGHTS) throw fail(400, 'STAY_TOO_LONG', `A stay can be at most ${MAX_STAY_NIGHTS} nights.`);
    return { start: from, end: to };
}

/** The business offers other dates. Returns the reservation. */
async function offer(prisma, { reservationId, businessProfileId, start, end, message = null, actorId = null, now = new Date() }) {
    return prisma.$transaction(async (tx) => {
        const held = await heldReservation(tx, reservationId);
        if (!held || held.r.businessProfileId !== businessProfileId) throw notFound();
        const { r, hotel, business } = held;
        assertOpen(r);
        if (r.customerId === null) throw fail(409, 'NO_ACCOUNT', 'This guest has no Azaman account to answer with. Call them instead.');
        await assertNotPaid(tx, r);
        const dates = readDates({ start, end }, { r, hotel, business, now });
        const words = readMessage(message);
        const room = hotel ? await assertRoomFree(tx, r, dates) : null;
        const price = hotel ? await priceOf(tx, r, room, dates) : {};
        const thinkUntil = new Date(now.getTime() + GUEST_ANSWER_HOURS * HOUR);
        return tx.reservation.update({
            where: { id: r.id },
            data: {
                proposedStartDatetime: dates.start,
                proposedEndDatetime: dates.end,
                counterProposeMessage: words,
                counterProposedAt: now,
                ...(r.status === 'PENDING' && (!r.expiresAt || new Date(r.expiresAt) < thinkUntil) ? { expiresAt: thinkUntil } : {}),
                metadata: { ..._obj(r.metadata), offer: { ...price, by: actorId, at: now.toISOString() } },
            },
        });
    });
}

const withoutOffer = (metadata, extra = {}) => {
    const { offer: _gone, ...rest } = _obj(metadata);
    return { ...rest, ...extra };
};
const CLEARED = Object.freeze({ proposedStartDatetime: null, proposedEndDatetime: null, counterProposeMessage: null, counterProposedAt: null });

async function guestOffer(tx, { reservationId, customerId }) {
    const held = await heldReservation(tx, reservationId);
    if (!held || held.r.customerId !== customerId) throw notFound();
    return held;
}

/** The guest says yes. Returns { reservation, wasPending }. */
async function accept(prisma, { reservationId, customerId, now = new Date() }) {
    try {
        return await prisma.$transaction(async (tx) => {
            const { r, hotel } = await guestOffer(tx, { reservationId, customerId });
            if (!r.proposedStartDatetime) throw fail(409, 'NO_OFFER', 'There are no other dates to answer.');
            await assertNotPaid(tx, r);
            assertOpen(r);
            const { startDatetime: start, endDatetime: end } = otherDatesOf(r);
            // A day stay can still be taken until an hour before it ends.
            const over = r.dayStay ? new Date(end).getTime() - GUEST_LAST_CALL_MS < new Date(now).getTime()
                : new Date(start) < (hotel ? startOfUtcDay(now) : now);
            if (over) throw fail(409, 'DATES_PAST', 'Those dates have passed. Ask for others.');
            if (hotel) await assertRoomFree(tx, r, { start, end });
            const agreed = _obj(_obj(r.metadata).offer);
            const wasPending = r.status === 'PENDING';
            const reservation = await tx.reservation.update({
                where: { id: r.id },
                data: {
                    startDatetime: start,
                    endDatetime: end,
                    ...CLEARED,
                    ...(agreed.amountGhs ? { amountGhs: agreed.amountGhs } : {}),
                    ...(agreed.amountUsdc ? { amountUsdc: agreed.amountUsdc } : {}),
                    ...(wasPending ? { status: 'CONFIRMED', confirmedAt: now } : {}),
                    metadata: withoutOffer(r.metadata, {
                        movedFromDates: { start: r.startDatetime, end: r.endDatetime, amountGhs: r.amountGhs == null ? null : String(r.amountGhs), at: now.toISOString() },
                    }),
                },
            });
            return { reservation, wasPending };
        });
    } catch (err) {
        if (isCapacityRefusal(err)) throw fail(409, 'BOOKED', 'Those dates were just taken. Ask for others.');
        throw err;
    }
}

/** Without an answer to the offer: a request waits for the business again, with a fresh window. */
async function clearOffer(tx, { r, hotel, now }) {
    const fresh = r.status !== 'PENDING' ? null
        : (hotel && await stayAcceptDeadline(tx, { ...r, createdAt: now })) || new Date(now.getTime() + GUEST_ANSWER_HOURS * HOUR);
    return tx.reservation.update({
        where: { id: r.id },
        data: { ...CLEARED, ...(fresh ? { expiresAt: fresh } : {}), metadata: withoutOffer(r.metadata, { offerAnsweredAt: now.toISOString() }) },
    });
}

/** The guest says no. Returns { reservation, offered }. */
async function decline(prisma, { reservationId, customerId, now = new Date() }) {
    return prisma.$transaction(async (tx) => {
        const { r, hotel } = await guestOffer(tx, { reservationId, customerId });
        if (!r.proposedStartDatetime) throw fail(409, 'NO_OFFER', 'There are no other dates to answer.');
        assertOpen(r);
        const { startDatetime: start, endDatetime: end } = otherDatesOf(r);
        return { reservation: await clearOffer(tx, { r, hotel, now }), offered: { start, end } };
    });
}

/** The business cannot say yes for the guest. Always throws: why. */
async function refuseOwnAnswer(prisma, { reservationId, businessProfileId }) {
    return prisma.$transaction(async (tx) => {
        const held = await heldReservation(tx, reservationId);
        if (!held || held.r.businessProfileId !== businessProfileId) throw notFound();
        if (!held.r.proposedStartDatetime) throw fail(400, 'NO_OFFER', 'No other dates are offered.');
        await assertNotPaid(tx, held.r);
        throw fail(409, 'GUEST_ANSWERS', 'Only the guest can say yes to these dates. They have been asked.');
    });
}

/** The business takes its own offer back. */
async function takeBack(prisma, { reservationId, businessProfileId, now = new Date() }) {
    return prisma.$transaction(async (tx) => {
        const held = await heldReservation(tx, reservationId);
        if (!held || held.r.businessProfileId !== businessProfileId) throw notFound();
        if (!held.r.proposedStartDatetime) throw fail(400, 'NO_OFFER', 'No other dates are offered.');
        return clearOffer(tx, { ...held, now });
    });
}

module.exports = { offer, accept, decline, takeBack, refuseOwnAnswer, isCapacityRefusal, GUEST_ANSWER_HOURS };
