// services/reservationNotices.js
// =============================================================================
// Telling both sides of a reservation what happened: the words, and who hears.
// Call after the commit; none of these throws (services/tellBusiness.js).
//
//   newRequest         the business: somebody asks, and by when to answer
//   timeRunningOut     whoever the request waits for, once per deadline
//   confirmed/declined the guest
//   otherDatesOffered  the guest
//   otherDatesAnswered the business: yes or no
//   offerTakenBack     the guest
//   guestAsked         the business: towels, a clean, a repair, something else
//   guestRequestDone   the guest
//
// These serve every kind of business that takes reservations. Eat's tables have
// their own bookings and their own notices.
// =============================================================================
'use strict';

const logger = require('../src/config/logger');
const { tellBusiness, tellPerson } = require('./tellBusiness');
const { isHotel, whenWords, ghs2, guestOf, dayWords, timeWords } = require('./reservationView');

/** Who can answer a request: the front desk, by either right. */
const ANSWER_RIGHTS = Object.freeze(['reservations.manage', 'hotel.front_desk.manage']);
const ROOM_WORK_RIGHTS = Object.freeze(['hotel.housekeeping.manage', 'hotel.front_desk.manage']);

/** The parts of an app these need, for a worker that has no app. */
const asApp = ({ prisma, notificationService = null, io = null }) => ({
    get: (key) => ({ prisma, notificationService, socketio: io, io }[key]),
});

async function load(app, reservationId) {
    const prisma = app.get('prisma');
    const r = await prisma.reservation.findUnique({
        where: { id: reservationId },
        include: {
            customer: { select: { id: true, username: true } },
            businessProfile: { select: { id: true, businessName: true, category: true } },
        },
    });
    if (!r) return null;
    const hotel = isHotel(r.businessProfile);
    const room = hotel && r.serviceItemId
        ? await prisma.hotelRoom.findFirst({ where: { id: r.serviceItemId, businessProfileId: r.businessProfileId }, select: { roomNumber: true } })
        : null;
    return {
        r, hotel, prisma,
        business: r.businessProfile.businessName,
        who: guestOf(r).name || 'A guest',
        what: room ? `Room ${room.roomNumber}, ` : '',
        when: whenWords({ start: r.startDatetime, end: r.endDatetime, hotel, dayStay: r.dayStay }),
        price: r.currency === 'GHS' && r.amountGhs != null && Number(r.amountGhs) > 0 ? `GH₵ ${ghs2(r.amountGhs)}` : null,
    };
}

/** Where a tap takes the guest: their stay, or their bookings. */
const guestPage = (r, hotel) => ({ route: hotel ? `/stays/${r.id}` : '/bookings?tab=reservations', reservationId: r.id });

const quietly = (name, fn) => async (app, reservationId, ...rest) => {
    try {
        const seen = await load(app, reservationId);
        return seen ? await fn(app, seen, ...rest) : false;
    } catch (err) {
        logger.warn({ err, reservationId, notice: name }, '[reservationNotices] not sent');
        return false;
    }
};

const toBusiness = (app, { r }, { title, body, type, except = null }) => tellBusiness(app, {
    businessProfileId: r.businessProfileId, rights: ANSWER_RIGHTS, title, body, type, except,
    opens: 'RESERVATION', ids: { reservationId: r.id },
});
const toGuest = (app, { r, hotel }, { title, body }) => tellPerson(app, {
    userId: r.customerId, title, body, payload: guestPage(r, hotel),
});

const clock = (at, now) => (new Date(at).toISOString().slice(0, 10) === new Date(now).toISOString().slice(0, 10)
    ? timeWords(at) : `${timeWords(at)} on ${dayWords(at)}`);

const newRequest = quietly('newRequest', (app, seen, { answerBy = null, now = new Date() } = {}) => toBusiness(app, seen, {
    type: 'RESERVATION_NEW',
    title: 'New request',
    body: `${seen.who} asks for ${seen.what}${seen.when}${seen.price ? `, ${seen.price}` : ''}.`
        + (answerBy ? ` Answer by ${clock(answerBy, now)}.` : ' It waits for your answer.'),
    except: seen.r.customerId,
}));

/** A stay paid in Azaman is confirmed already; the desk still has to know. */
const newPaidStay = quietly('newPaidStay', (app, seen) => toBusiness(app, seen, {
    type: 'RESERVATION_NEW',
    title: 'New paid stay',
    body: `${seen.r.reservationRef}: ${seen.what}${seen.when}. Paid in Azaman and held until the guest checks in with their QR.`,
    except: seen.r.customerId,
}));

const timeRunningOut = quietly('timeRunningOut', (app, seen, { waitingFor, minutesLeft }) => {
    const left = `${minutesLeft} ${minutesLeft === 1 ? 'minute' : 'minutes'} left`;
    if (waitingFor === 'GUEST') {
        return toGuest(app, seen, {
            title: `${left} to answer`,
            body: `${seen.business} offered you other dates. Say yes or no, or the request is closed.`,
        });
    }
    return toBusiness(app, seen, {
        type: 'RESERVATION_NEW',
        title: `${left} to answer`,
        body: `${seen.who} still waits: ${seen.what}${seen.when}. After that the request is closed.`,
    });
});

const confirmed = quietly('confirmed', (app, seen) => toGuest(app, seen, {
    title: seen.hotel ? 'Your stay is confirmed' : 'Your booking is confirmed',
    body: `${seen.business} said yes: ${seen.what}${seen.when}.${seen.price && !seen.r.escrowId ? ' Open it to see how to pay.' : ''}`,
}));

const declined = quietly('declined', (app, seen, { reason = null } = {}) => toGuest(app, seen, {
    title: seen.hotel ? 'The hotel cannot take your request' : 'Your request was declined',
    body: `${seen.business} said no to ${seen.when}. Nothing was charged.${reason ? ` Reason: ${String(reason).slice(0, 140)}` : ''}`,
}));

const otherDatesAnswered = quietly('otherDatesAnswered', (app, seen, { accepted, offered = null }) => toBusiness(app, seen, {
    type: accepted ? 'RESERVATION_CONFIRMED' : 'COUNTER_PROPOSAL',
    title: accepted ? 'The guest said yes' : 'The guest said no',
    body: accepted
        ? `${seen.who} takes ${seen.what}${seen.when}${seen.price ? `, ${seen.price}` : ''}. It is confirmed.`
        : `${seen.who} cannot come ${offered ? whenWords({ ...offered, hotel: seen.hotel, dayStay: seen.r.dayStay }) : 'on the dates you offered'}. `
            + (seen.r.status === 'PENDING' ? `Their request for ${seen.when} still waits for you.` : `Their booking for ${seen.when} stays as it was.`),
    except: seen.r.customerId,
}));

const offerTakenBack = quietly('offerTakenBack', (app, seen) => toGuest(app, seen, {
    title: 'Other dates taken back',
    body: `${seen.business} no longer offers the other dates. ${seen.r.status === 'PENDING' ? 'Your request still waits for their answer.' : `Your booking for ${seen.when} stays as it was.`}`,
}));

/** `request` is the guest's view of it (stayRequestService.requestView). */
const guestAsked = quietly('guestAsked', (app, seen, { request, roomNumber = null, askedBy = null }) => tellBusiness(app, {
    businessProfileId: seen.r.businessProfileId, rights: ROOM_WORK_RIGHTS, except: askedBy,
    title: roomNumber ? `Room ${roomNumber}: ${request.label}` : request.label,
    body: request.note ? request.note.slice(0, 160) : `${seen.who} asked just now.`,
    opens: 'ROOM_TASK', ids: { taskId: request.id, reservationId: seen.r.id },
}));

const guestRequestDone = quietly('guestRequestDone', (app, seen, { label }) => toGuest(app, seen, {
    title: `Done: ${label}`,
    body: `${seen.business} finished what you asked for. Tell the front desk if something is missing.`,
}));

module.exports = {
    ANSWER_RIGHTS, asApp, newRequest, newPaidStay, timeRunningOut, confirmed, declined, otherDatesAnswered, offerTakenBack,
    guestAsked, guestRequestDone,
};
