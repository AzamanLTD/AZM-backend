// services/transitCounterSaleService.js
// =============================================================================
// Ride: the station counter.
//
// An agent sells seats at the station from the portal or a phone. They pick
// the trip and seats on the same seat map the app shows, and the sale uses
// the same seat rows, the same holds and the same trip row lock as an app
// booking (transitBookingService.bookSeats, transitSeatHoldService), so a
// seat can never be sold twice, at the counter or in the app:
//   • UNIQUE (tripId, seatId) on TransitBookingSeat is the backstop;
//   • a seat with a live hold by anyone else is refused;
//   • the trip row is locked before checking capacity, so holds, app
//     bookings and counter sales on one trip go one at a time.
//
// Two ways to pay:
//   CASH    The buyer pays the agent. The booking is CONFIRMED at once with no
//           escrow; customerId is NULL when the buyer has no Azaman account
//           (their name and phone are kept in metadata.buyer). The cash is
//           the operator's: it is reported per trip (tripReport counterCash)
//           and never passes through Azaman.
//   WALLET  The agent holds the seats in the passenger's name (their AZM-ID);
//           the passenger pays from their own wallet in the app, with their
//           own approval and second factor, exactly as an app booking. The
//           booking is recorded as a counter sale (soldBy = the agent). The
//           agent never moves a passenger's money.
//
// The ticket: a printable ticket with a ticket code (and a QR of it) the
// conductor scans or types to board the passenger (boardCounterTicket). It
// can also go by SMS when the admin switch GlobalSettings.rideCounterSmsEnabled
// is on and the business's SMS channel is connected: the SMS is QUEUED in the
// business's message log. No SMS provider is called from here.
//
// Every function takes businessProfileId, the business the caller acts for
// (requirePermission 'transit.counter.sell'), and the trip must be its own.
// =============================================================================
'use strict';

const crypto = require('crypto');
const fares = require('./transitFares');
const { newBillNumber } = require('./billNumber');
const seatHolds = require('./transitSeatHoldService');
const { bookableSeats } = require('./transitSeatLayout');
const { lockWorkAuthority } = require('./access/lockWorkAuthority');
const { normalizeAzamanId } = require('./transitBoardingService');
const { TRANSIT_WINDOW_MS } = require('./qrCheckInService');

const PAID_BY = Object.freeze({ CASH: 'CASH', WALLET: 'WALLET' });
const UNSELLABLE_TRIP_STATUSES = ['CANCELLED', 'DEPARTED', 'ARRIVED', 'COMPLETED'];
const MAX_SEATS_PER_SALE = seatHolds.MAX_SEATS_PER_HOLD;
const TICKET_PREFIX = 'AZT1';
const SMS_EVENT = 'TRANSIT_COUNTER_TICKET';
const SMS_NOTICE_EVENT = 'TRANSIT_TRIP_NOTICE';

const _err = (code, message, httpStatus = 400, extra = {}) =>
    Object.assign(new Error(message), { code, httpStatus, status: httpStatus, ...extra });
const _meta = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
const _text = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

// Six characters a person can read off paper and type: no 0/O, 1/I/L.
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const _ticketCode = () => {
    const bytes = crypto.randomBytes(6);
    let out = '';
    for (const b of bytes) out += CODE_ALPHABET[b % CODE_ALPHABET.length];
    return out;
};
const _genRef = (prisma) => newBillNumber((bookingRef) => prisma.transitBooking.findUnique({ where: { bookingRef }, select: { id: true } }));

/**
 * A Ghana phone number as +233…, or another country's in E.164. Spaces,
 * dashes and brackets are ignored. Returns null for anything else.
 */
const normalizePhone = (value) => {
    if (typeof value !== 'string') return null;
    const v = value.trim().replace(/[\s\-().]/g, '');
    if (/^0\d{9}$/.test(v)) return `+233${v.slice(1)}`;
    if (/^233\d{9}$/.test(v)) return `+${v}`;
    if (/^\+\d{9,15}$/.test(v)) return v;
    return null;
};

/** What the QR on a printed ticket holds, and what boarding reads back. */
const ticketPayload = (bookingRef, code) => `${TICKET_PREFIX}.${bookingRef}.${code}`;
const parseTicket = (value) => {
    const v = typeof value === 'string' ? value.trim().toUpperCase() : '';
    // Tickets sold before 25 Dec 2026 carry a short number (TRN-...).
    const m = /^AZT1\.(AZM-\d{8}-\d{9}|TRN-[0-9A-F]{8})\.([A-Z0-9]{6})$/.exec(v);
    return m ? { bookingRef: m[1], code: m[2] } : null;
};

const _ownTrip = async (db, { tripId, businessProfileId }) => {
    const trip = tripId && businessProfileId
        ? await db.transitTrip.findUnique({
            where: { id: String(tripId) },
            include: {
                vehicle: { include: { seatMap: true } },
                businessProfile: { select: { id: true, userId: true, isSuspended: true, businessName: true } },
            },
        })
        : null;
    if (!trip || trip.businessProfileId !== businessProfileId) throw _err('NOT_FOUND', 'Trip not found.', 404);
    return trip;
};

const _assertSellable = (trip, now) => {
    if (UNSELLABLE_TRIP_STATUSES.includes(trip.status)) throw _err('TRIP_CLOSED', 'This trip is no longer taking bookings.', 409);
    if (trip.departureAt && new Date(trip.departureAt).getTime() <= now) {
        throw _err('TRIP_DEPARTED', 'This trip has already left.', 409);
    }
    if (trip.businessProfile && trip.businessProfile.isSuspended) {
        throw _err('TRIP_CLOSED', 'This business is not taking bookings.', 409);
    }
};

const _seatList = (seatIds) => {
    if (!Array.isArray(seatIds) || seatIds.length === 0) throw _err('BAD_REQUEST', 'Pick at least one seat.');
    if (seatIds.some((s) => typeof s !== 'string' || !s.trim())) throw _err('BAD_REQUEST', 'Seat ids must be text.');
    if (new Set(seatIds.map((s) => s.trim())).size !== seatIds.length) throw _err('DUPLICATE_SEATS', 'Each seat can be chosen once.');
    if (seatIds.length > MAX_SEATS_PER_SALE) {
        throw _err('TOO_MANY_SEATS', `At most ${MAX_SEATS_PER_SALE} seats can be sold at once.`);
    }
    return seatIds.map((s) => s.trim());
};

// =============================================================================
// Holds at the counter
// =============================================================================

/**
 * The agent holds seats while the buyer pays cash. One hold per agent per
 * trip; picking again replaces it. Not counted against any passenger's cap.
 */
const holdAtCounter = async (prisma, { tripId, businessProfileId, sellerUserId, seatIds, now = () => new Date() }) => {
    if (!sellerUserId) throw _err('BAD_REQUEST', 'The seller is required.');
    const seats = _seatList(seatIds);
    const trip = await _ownTrip(prisma, { tripId, businessProfileId });
    _assertSellable(trip, now().getTime());
    return seatHolds.holdSeats(prisma, { tripId: trip.id, customerId: sellerUserId, seatIds: seats, now, counter: true });
};

/** The agent lets their own counter hold go. */
const releaseCounterHold = async (prisma, { holdId, sellerUserId }) =>
    seatHolds.releaseHold(prisma, { holdId, customerId: sellerUserId });

/**
 * WALLET at the counter: hold seats in the passenger's name (their AZM-ID)
 * for them to pay in their app. The passenger is told at once. Returns the
 * hold and the passenger's AZM-ID and first name only.
 */
const holdForPassenger = async (prisma, {
    tripId, businessProfileId, sellerUserId, seatIds, azamanId, now = () => new Date(), notify = null,
}) => {
    if (!sellerUserId) throw _err('BAD_REQUEST', 'The seller is required.');
    const seats = _seatList(seatIds);
    const given = normalizeAzamanId(azamanId);
    if (!given) throw _err('AZAMAN_ID_REQUIRED', "Enter the passenger's AZM-ID from their app.");
    const trip = await _ownTrip(prisma, { tripId, businessProfileId });
    _assertSellable(trip, now().getTime());
    if (!fares.isCediTrip(trip)) {
        throw _err('CEDI_FARE_REQUIRED', 'Set a cedi fare on this trip before selling it at the counter.', 409);
    }
    const passenger = await prisma.user.findFirst({
        where: { azamanId: given },
        select: { id: true, azamanId: true, displayName: true, username: true },
    });
    if (!passenger) throw _err('PASSENGER_NOT_FOUND', 'No Azaman account has that AZM-ID.', 404);
    if (trip.businessProfile && passenger.id === trip.businessProfile.userId) {
        throw _err('SELF_PAYMENT', 'The business owner cannot pay for seats on their own trip.', 409);
    }
    const hold = await seatHolds.holdSeats(prisma, {
        tripId: trip.id, customerId: passenger.id, seatIds: seats, now, counter: true, soldById: sellerUserId,
    });
    const title = 'Seats held for you';
    const body = `Seat${seats.length > 1 ? 's' : ''} ${seats.join(', ')} on ${trip.origin} → ${trip.destination} `
        + `are held for you for ${hold.minutes} minutes. Pay in the app to get your boarding pass.`;
    const payload = { route: '/marketplace/transit', action: 'TRANSIT_COUNTER_HOLD', type: 'TRANSIT_COUNTER_HOLD', tripId: trip.id, holdId: hold.id, seatIds: seats };
    try {
        if (notify && typeof notify.sendNotification === 'function') {
            await notify.sendNotification({ userId: passenger.id, title, body, category: 'GENERAL', actionPayload: payload });
        } else {
            await prisma.notification.create({ data: { userId: passenger.id, category: 'GENERAL', title, body, actionPayload: payload } });
        }
        if (global._io) global._io.to(`user_${passenger.id}`).emit('transit_counter_hold', payload);
    } catch (_) { /* the hold stands; the agent can tell the passenger to open the app */ }
    const name = String(passenger.displayName || passenger.username || '').trim().split(/\s+/)[0] || null;
    return { hold, passenger: { azamanId: passenger.azamanId, firstName: name } };
};

// =============================================================================
// SMS (queued only; no provider is called here)
// =============================================================================

/**
 * Queues an SMS in the business's message log when the admin switch is on and
 * the business's SMS channel is connected. Returns
 * { status: 'QUEUED' | 'OFF' | 'NOT_CONNECTED' | 'NO_PHONE' | 'FAILED' }.
 */
const queueSms = async (db, { businessProfileId, phone, message, eventType }) => {
    if (!phone) return { status: 'NO_PHONE' };
    try {
        const settings = await db.globalSettings.findUnique({ where: { id: 1 }, select: { rideCounterSmsEnabled: true } });
        if (!settings || settings.rideCounterSmsEnabled !== true) return { status: 'OFF' };
        const config = await db.businessMessagingConfig.findUnique({ where: { businessProfileId }, select: { smsConnected: true } });
        if (!config || !config.smsConnected) return { status: 'NOT_CONNECTED' };
        const row = await db.businessMessageLog.create({
            data: {
                businessProfileId,
                channel: 'sms',
                recipient: String(phone).slice(0, 20),
                message: String(message).slice(0, 500),
                status: 'QUEUED',
                eventType,
            },
            select: { id: true },
        });
        return { status: 'QUEUED', messageId: row.id };
    } catch (_) {
        return { status: 'FAILED' };
    }
};

// =============================================================================
// The ticket
// =============================================================================

const _ticketOf = ({ booking, trip, seats, businessName }) => {
    const meta = _meta(booking.metadata);
    const t = _meta(meta.ticket);
    const buyer = _meta(meta.buyer);
    return {
        bookingId: booking.id,
        bookingRef: booking.bookingRef,
        code: t.code || null,
        qr: t.code ? ticketPayload(booking.bookingRef, t.code) : null,
        businessName: businessName || null,
        routeName: trip.routeName || null,
        origin: trip.origin,
        destination: trip.destination,
        departureAt: trip.departureAt,
        seats: seats.map((s) => ({ seatId: s.seatId, passengerName: s.passengerName || null })),
        buyerName: buyer.name || null,
        currency: 'GHS',
        totalGhs: booking.amountGhs != null ? Number(booking.amountGhs).toFixed(2) : null,
        paidBy: meta.paidBy || null,
        soldAt: meta.soldAt || null,
        status: booking.status,
    };
};

const _smsText = (ticket) => {
    const when = ticket.departureAt ? new Date(ticket.departureAt).toISOString().slice(0, 16).replace('T', ' ') : '';
    return `${ticket.businessName || 'Azaman Ride'}: ${ticket.origin} to ${ticket.destination} ${when} UTC. `
        + `Seat ${ticket.seats.map((s) => s.seatId).join(', ')}. Ticket ${ticket.bookingRef}, code ${ticket.code}. `
        + 'Show this to the conductor.';
};

// =============================================================================
// Selling for cash
// =============================================================================

const tripChanged = () => _err('TRIP_CHANGED', 'The departure or vehicle changed. Check the trip again.', 409);
const cellsOf = (trip) => new Map(bookableSeats(trip.vehicle?.seatMap?.layout).map((cell) => [cell.seatId, cell]));

// A departure is the exact UTC timestamp returned by the counter. Only
// omission means that an older client did not send a review.
function checkDeparture(trip, expectedDepartureAt, expectedVehicleId) {
    if (expectedDepartureAt !== undefined) {
        const date = new Date(typeof expectedDepartureAt === 'string' ? expectedDepartureAt : NaN);
        if (!Number.isFinite(+date) || date.toISOString() !== expectedDepartureAt) {
            throw _err('BAD_REQUEST', 'Send the reviewed departure time.');
        }
    }
    if (expectedVehicleId !== undefined && (typeof expectedVehicleId !== 'string'
        || !expectedVehicleId || expectedVehicleId.trim() !== expectedVehicleId)) {
        throw _err('BAD_REQUEST', 'Send the reviewed vehicle ID.');
    }
    if ((expectedDepartureAt !== undefined && expectedDepartureAt !== trip.departureAt.toISOString())
        || (expectedVehicleId !== undefined && expectedVehicleId !== trip.vehicleId)) throw tripChanged();
}

function checkSeatQuote(trip, seats, reviewed, quote) {
    if (quote === undefined) return;
    const invalid = () => _err('BAD_REQUEST', 'Send the reviewed seats and fares.');
    if (!Array.isArray(quote) || quote.length !== seats.length) throw invalid();
    const remaining = new Set(seats);
    for (const line of quote) {
        if (!line || !remaining.delete(line.seatId)
            || !Number.isInteger(line.row) || !Number.isInteger(line.col)
            || typeof line.fareGhs !== 'string' || !/^\d{1,12}\.\d{2}$/.test(line.fareGhs)) throw invalid();
        const cell = reviewed.get(line.seatId);
        if (cell.row !== line.row || cell.col !== line.col) {
            throw _err('SEAT_MAP_CHANGED', 'A seat moved. Check the seat map again.', 409);
        }
        if (!fares.seatFareGhs(trip, cell).equals(line.fareGhs)) {
            throw _err('PRICE_CHANGED', 'A seat fare changed. Check the fares again.', 409);
        }
    }
}

function checkSale(trip, current, seats, reviewed) {
    if (trip.vehicleId !== current.vehicleId || +trip.departureAt !== +current.departureAt
        || trip.origin !== current.origin || trip.destination !== current.destination) throw tripChanged();
    if (!fares.isCediTrip(current)) {
        throw _err('CEDI_FARE_REQUIRED', 'Set a cedi fare on this trip before selling it at the counter.', 409);
    }
    const cells = cellsOf(current);
    for (const id of seats) {
        const before = reviewed.get(id);
        const after = cells.get(id);
        if (!after || before.row !== after.row || before.col !== after.col
            || before.tier !== after.tier || before.type !== after.type) {
            throw _err('SEAT_MAP_CHANGED', 'The seat map just changed. Pick the seats again.', 409);
        }
    }
    // Two tier prices can move in opposite directions without changing the total.
    if (seats.some((id) => !fares.seatFareGhs(trip, reviewed.get(id)).equals(fares.seatFareGhs(current, cells.get(id))))) {
        throw _err('PRICE_CHANGED', 'The fare changed. Check the seats and fares again.', 409,
            { totalGhs: fares.priceSeatsGhs(current, seats).toFixed(2) });
    }
}

/**
 * Sells seats for cash. The agent's own counter hold on these seats (if any)
 * is used up. Returns { booking, ticket, sms }.
 */
const sellForCash = async (prisma, {
    tripId, businessProfileId, sellerUserId, seatIds, passengerNames = [], buyerName, buyerPhone,
    sendSms = false, expectedTotalGhs = null, expectedDepartureAt, expectedVehicleId, expectedSeats, authority, now = () => new Date(),
}) => {
    if (!sellerUserId) throw _err('BAD_REQUEST', 'The seller is required.');
    const seats = _seatList(seatIds);
    const name = _text(buyerName, 120);
    if (!name) throw _err('BUYER_NAME_REQUIRED', "Enter the buyer's name.");
    const rawPhone = _text(buyerPhone, 32);
    const phone = rawPhone ? normalizePhone(rawPhone) : null;
    if (rawPhone && !phone) throw _err('BAD_PHONE', 'That phone number does not look right.');
    if (sendSms && !phone) throw _err('PHONE_REQUIRED', 'Enter a phone number to send the ticket by SMS.');
    if (passengerNames != null && !Array.isArray(passengerNames)) throw _err('BAD_REQUEST', 'passengerNames must be a list.');
    const names = seats.map((_, i) => _text((passengerNames || [])[i], 120) || null);

    const trip = await _ownTrip(prisma, { tripId, businessProfileId });
    checkDeparture(trip, expectedDepartureAt, expectedVehicleId);
    _assertSellable(trip, now().getTime());
    if (!fares.isCediTrip(trip)) {
        throw _err('CEDI_FARE_REQUIRED', 'Set a cedi fare on this trip before selling it at the counter.', 409);
    }
    const reviewed = cellsOf(trip);
    const invalid = seats.filter((s) => !reviewed.has(s));
    if (invalid.length) throw _err('BAD_SEATS', `Not seats on this coach: ${invalid.join(', ')}.`, 400, { seats: invalid });
    checkSeatQuote(trip, seats, reviewed, expectedSeats);
    const fareGhs = fares.priceSeatsGhs(trip, seats);
    // The agent told the buyer a total: if the fare changed since the seat
    // map was read, refuse instead of selling at another price.
    if (expectedTotalGhs != null && expectedTotalGhs !== '') {
        const approved = fares.ghsOrNull(expectedTotalGhs);
        if (approved == null || !approved.equals(fareGhs)) {
            throw _err('PRICE_CHANGED', `The fare changed: the total is now GH₵${fareGhs.toFixed(2)}.`, 409, { totalGhs: fareGhs.toFixed(2) });
        }
    }

    const code = _ticketCode();
    const bookingRef = await _genRef(prisma);
    const testing = await require('./testingBusiness').isTestingBusiness(prisma, trip.businessProfileId).catch(() => false);
    let out;
    try {
        out = await prisma.$transaction(async (tx) => {
            // Use the editor's lock order. A queued sale must still match the
            // trip, cells, fares and seller after waiting for those rows.
            await tx.$executeRaw`SELECT id FROM "TransitTrip" WHERE id = ${trip.id} FOR UPDATE`;
            await tx.$executeRaw`SELECT id FROM "TransitSeatMap" WHERE "vehicleId" = ${trip.vehicleId} FOR SHARE`;
            // HTTP sales always carry the authority established by middleware.
            if (authority) {
                await lockWorkAuthority(tx, {
                    actor: { id: sellerUserId, role: authority.role }, context: authority.context,
                    businessProfileId, locationId: null, method: 'POST', right: 'transit.counter.sell', requireStored: true,
                });
            }
            const current = await _ownTrip(tx, { tripId: trip.id, businessProfileId });
            const at = now();
            _assertSellable(current, at.getTime());
            checkSale(trip, current, seats, reviewed);
            const capacity = await tx.transitTrip.updateMany({
                where: {
                    id: trip.id,
                    status: { notIn: UNSELLABLE_TRIP_STATUSES },
                    availableSeats: { gte: seats.length },
                    departureAt: trip.departureAt,
                },
                data: { availableSeats: { decrement: seats.length } },
            });
            if (capacity.count !== 1) {
                throw _err('TRIP_UNAVAILABLE', 'This trip is no longer taking bookings, or the seats are gone.', 409);
            }
            const taken = await tx.transitBookingSeat.findMany({ where: { tripId: trip.id, seatId: { in: seats } }, select: { seatId: true } });
            if (taken.length) {
                const ids = taken.map((t) => t.seatId).sort();
                throw _err('SEATS_TAKEN', `Seat${ids.length > 1 ? 's' : ''} ${ids.join(', ')} ${ids.length > 1 ? 'are' : 'is'} already sold.`, 409, { seats: ids });
            }
            // Anyone else's live hold (a passenger paying in the app, another
            // agent) refuses the sale; the agent's own counter hold is used up.
            await seatHolds.consumeForBookingTx(tx, { tripId: trip.id, seatIds: seats, customerId: sellerUserId, now: at });

            const booking = await tx.transitBooking.create({
                data: {
                    businessProfileId: trip.businessProfileId,
                    vehicleId: trip.vehicleId,
                    customerId: null,
                    tripId: trip.id,
                    status: 'CONFIRMED',
                    pickupAddress: trip.origin,
                    dropoffAddress: trip.destination,
                    scheduledAt: trip.departureAt,
                    amountUsdc: 0,
                    currency: 'GHS',
                    amountGhs: fareGhs,
                    feeGhs: 0,
                    bookingRef,
                    metadata: {
                        channel: 'COUNTER',
                        paidBy: PAID_BY.CASH,
                        soldBy: sellerUserId,
                        soldAt: at.toISOString(),
                        ...(testing ? { testing: true } : {}),
                        buyer: { name, phone },
                        ticket: { code },
                    },
                },
            });
            await tx.transitBookingSeat.createMany({
                data: seats.map((seatId, i) => ({ bookingId: booking.id, tripId: trip.id, seatId, passengerName: names[i] })),
            });
            const seatRows = seats.map((seatId, i) => ({ seatId, passengerName: names[i] }));
            return { booking, seatRows };
        });
    } catch (err) {
        if (err && err.code === 'P2002') {
            throw _err('SEATS_TAKEN', 'One of these seats was just sold. Pick again.', 409);
        }
        throw err;
    }

    const ticket = _ticketOf({ booking: out.booking, trip, seats: out.seatRows, businessName: trip.businessProfile && trip.businessProfile.businessName });
    // After the commit: the sale stands whatever happens to the SMS.
    const sms = sendSms
        ? await queueSms(prisma, { businessProfileId, phone, message: _smsText(ticket), eventType: SMS_EVENT })
        : { status: 'NOT_ASKED' };
    return { booking: out.booking, ticket, sms };
};

/** The ticket again (to reprint, or to send by SMS again). */
const counterTicket = async (prisma, { bookingId, businessProfileId, sendSms = false }) => {
    const booking = bookingId
        ? await prisma.transitBooking.findUnique({
            where: { id: String(bookingId) },
            include: {
                seats: { select: { seatId: true, passengerName: true } },
                trip: true,
                businessProfile: { select: { businessName: true } },
            },
        })
        : null;
    if (!booking || booking.businessProfileId !== businessProfileId || _meta(booking.metadata).channel !== 'COUNTER') {
        throw _err('NOT_FOUND', 'Ticket not found.', 404);
    }
    const seats = [...booking.seats].sort((a, b) => a.seatId.localeCompare(b.seatId, undefined, { numeric: true }));
    const ticket = _ticketOf({ booking, trip: booking.trip || {}, seats, businessName: booking.businessProfile && booking.businessProfile.businessName });
    if (!sendSms) return { ticket, sms: { status: 'NOT_ASKED' } };
    if (!ticket.code) throw _err('NO_TICKET_CODE', 'This sale was paid in the app: the passenger has their pass there.', 409);
    const phone = _meta(_meta(booking.metadata).buyer).phone || null;
    const sms = await queueSms(prisma, { businessProfileId, phone, message: _smsText(ticket), eventType: SMS_EVENT });
    return { ticket, sms };
};

// =============================================================================
// Boarding by the ticket code
// =============================================================================

/**
 * The conductor scans the ticket's QR (or types the booking ref and code).
 * Boards a CONFIRMED counter ticket of this business inside the boarding
 * window (an hour either side of departure). The ticket is the evidence:
 * a cash sale has no Azaman money to release.
 *
 * A conductor with no signal scans the ticket and the phone sends it later
 * with scannedAt: the window is then judged at the time of the scan, as a
 * signed pass is (qrCheckInService.scanTimeOf): never in the future, never
 * more than 12 hours back. The booking is still claimed once.
 */
const OFFLINE_SCAN_MAX_MS = 12 * 60 * 60 * 1000;
const _scanTime = (scannedAt, received) => {
    if (scannedAt === undefined || scannedAt === null || scannedAt === '') return received;
    const t = new Date(scannedAt).getTime();
    if (!Number.isFinite(t)) throw _err('SCAN_TIME_INVALID', 'scannedAt is not a valid time.');
    if (t > received) return received;
    if (received - t > OFFLINE_SCAN_MAX_MS) {
        throw _err('SCAN_TOO_OLD', 'This scan was made more than 12 hours ago. Scan the ticket again.');
    }
    return t;
};
const boardCounterTicket = async (prisma, { businessProfileId, ticket, bookingRef, code, actorUserId = null, now: received = Date.now(), scannedAt = null }) => {
    const now = _scanTime(scannedAt, received);
    const parsed = ticket ? parseTicket(ticket) : {
        bookingRef: typeof bookingRef === 'string' ? bookingRef.trim().toUpperCase() : '',
        code: typeof code === 'string' ? code.trim().toUpperCase() : '',
    };
    if (!parsed || !parsed.bookingRef || !parsed.code) throw _err('BAD_TICKET', 'That is not a counter ticket.');
    const notFound = () => _err('TICKET_NOT_FOUND', 'No ticket matches that code.', 404);
    const booking = await prisma.transitBooking.findUnique({ where: { bookingRef: parsed.bookingRef } });
    if (!booking || booking.businessProfileId !== businessProfileId) throw notFound();
    const meta = _meta(booking.metadata);
    const stored = String(_meta(meta.ticket).code || '');
    if (meta.channel !== 'COUNTER' || !stored || stored.length !== parsed.code.length
        || !crypto.timingSafeEqual(Buffer.from(stored), Buffer.from(parsed.code))) {
        throw notFound();
    }
    if (booking.status === 'IN_PROGRESS') throw _err('ALREADY_BOARDED', 'This passenger is already boarded.', 409);
    if (booking.status !== 'CONFIRMED') throw _err('NOT_BOARDABLE', `This ticket is ${booking.status.toLowerCase()}.`, 409);
    const trip = booking.tripId
        ? await prisma.transitTrip.findUnique({ where: { id: booking.tripId }, select: { departureAt: true, status: true, origin: true, destination: true } })
        : null;
    if (trip && ['CANCELLED', 'COMPLETED', 'ARRIVED'].includes(trip.status)) {
        throw _err('TRIP_UNAVAILABLE', `This trip is ${String(trip.status).toLowerCase()}.`, 409);
    }
    const depAt = (trip && trip.departureAt) || booking.scheduledAt;
    const dep = depAt ? new Date(depAt).getTime() : null;
    if (dep == null) throw _err('NO_BOARDING_WINDOW', 'This ticket has no departure time to board against.', 409);
    if (now < dep - TRANSIT_WINDOW_MS) throw _err('BOARDING_NOT_OPEN', 'Boarding opens an hour before departure.', 409);
    if (now > dep + TRANSIT_WINDOW_MS) throw _err('BOARDING_CLOSED', 'The boarding window for this trip has closed.', 409);

    const at = new Date(now);
    const metadata = {
        ...meta,
        boarding: {
            method: 'COUNTER_TICKET', at: at.toISOString(), by: actorUserId,
            ...(now !== received ? { receivedAt: new Date(received).toISOString() } : {}),
        },
    };
    const claimed = await prisma.transitBooking.updateMany({
        where: { id: booking.id, status: 'CONFIRMED' },
        data: { status: 'IN_PROGRESS', checkedInAt: at, pickupTime: at, metadata },
    });
    if (claimed.count !== 1) throw _err('ALREADY_BOARDED', 'This passenger is already boarded.', 409);
    const seats = await prisma.transitBookingSeat.findMany({ where: { bookingId: booking.id }, select: { seatId: true, passengerName: true } });
    return {
        success: true,
        method: 'COUNTER_TICKET',
        booking: { id: booking.id, bookingRef: booking.bookingRef, status: 'IN_PROGRESS', tripId: booking.tripId, checkedInAt: at },
        seats,
        buyerName: _meta(meta.buyer).name || null,
        paidBy: meta.paidBy || null,
    };
};

module.exports = {
    PAID_BY, TICKET_PREFIX, SMS_EVENT, SMS_NOTICE_EVENT,
    normalizePhone, ticketPayload, parseTicket, queueSms,
    holdAtCounter, releaseCounterHold, holdForPassenger, sellForCash, counterTicket, boardCounterTicket,
};
