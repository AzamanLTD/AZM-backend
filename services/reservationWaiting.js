// services/reservationWaiting.js
// =============================================================================
// Requests that wait for an answer: until when, for whom, and the reminder
// shortly before they are closed.
//
//   GET /api/business-os/reservations/waiting   waitingFor(): every request of
//       this business that still waits, for any date, soonest deadline first.
//   sweepAnswerReminders()   every minute, with the sweep that closes them.
//
// The deadline is the one the sweeps close by (services/bookingExpiryService
// for hotels, workers/reservationNoShowWorker for every kind):
//   a hotel's request: its answer window (a setting), for a day stay no later
//   than its last hour, or expiresAt when that is later;
//   any other: when it starts, or 72 hours after it was made, or expiresAt
//   when that is later (other dates were offered and the guest is thinking).
// =============================================================================
'use strict';

const logger = require('../src/config/logger');
const settings = require('./orderExpirySettingsService');
const notices = require('./reservationNotices');
const { REQUEST_ANSWER_WINDOW_MS } = require('./reservationLifecycleService');
const { answerWindowEnds } = require('./bookingExpiryService');
const { isHotel, nightsBetween, kindOf, dayText, ghs2, guestOf, otherDatesOf } = require('./reservationView');

const MINUTE = 60 * 1000;
const REMIND_BEFORE_MS = 30 * MINUTE;
const MAX_LIST = 200;
const SCAN = 500;

const time = (d) => (d ? new Date(d).getTime() : 0);

/** When the request is closed if nobody answers. `acceptMinutes` is the hotel's window. */
function answerDeadline(r, { hotel, acceptMinutes }) {
    const own = hotel
        ? answerWindowEnds({ since: r.createdAt, minutes: acceptMinutes, dayStay: r.dayStay, endDatetime: r.endDatetime }).getTime()
        : Math.min(time(r.startDatetime), time(r.createdAt) + REQUEST_ANSWER_WINDOW_MS);
    return new Date(Math.max(own, time(r.expiresAt)));
}

/** GUEST while other dates wait for the guest's yes or no, or a payment for them; else the business. */
const waitsFor = (r) => (otherDatesOf(r) || r.escrow?.status === 'DRAFT' ? 'GUEST' : 'BUSINESS');

const SELECT = Object.freeze({
    id: true, reservationRef: true, status: true, businessProfileId: true, serviceItemId: true, partySize: true,
    startDatetime: true, endDatetime: true, dayStay: true, createdAt: true, expiresAt: true, currency: true, amountGhs: true, customerNotes: true,
    customerId: true, guestName: true, guestPhone: true, metadata: true,
    proposedStartDatetime: true, proposedEndDatetime: true, counterProposeMessage: true, counterProposedAt: true,
    customer: { select: { id: true, username: true, phoneNumber: true, profilePictureUrl: true } },
    escrow: { select: { status: true } },
});

/** Everything that still waits, for the desk and the owner. */
async function waitingFor(prisma, { businessProfileId, now = new Date() }) {
    const business = await prisma.businessProfile.findUnique({ where: { id: businessProfileId }, select: { category: true } });
    const hotel = isHotel(business);
    const [rows, acceptMinutes] = await Promise.all([
        prisma.reservation.findMany({ where: { businessProfileId, status: 'PENDING' }, select: SELECT, orderBy: { createdAt: 'asc' }, take: MAX_LIST }),
        hotel ? settings.resolveMinutes(prisma, 'stay.merchantAcceptMinutes', businessProfileId) : null,
    ]);
    const roomIds = hotel ? [...new Set(rows.map((r) => r.serviceItemId).filter(Boolean))] : [];
    const rooms = roomIds.length
        ? await prisma.hotelRoom.findMany({ where: { id: { in: roomIds }, businessProfileId }, select: { id: true, roomNumber: true, roomType: true, floor: true } })
        : [];
    const roomById = new Map(rooms.map((room) => [room.id, room]));
    const waiting = rows.map((r) => {
        const answerBy = answerDeadline(r, { hotel, acceptMinutes });
        return {
            id: r.id,
            reservationRef: r.reservationRef,
            waitingFor: waitsFor(r),
            answerBy,
            // 0 when the time is up and the request is about to close.
            minutesLeft: Math.max(0, Math.floor((answerBy.getTime() - now.getTime()) / MINUTE)),
            guest: guestOf(r),
            startDatetime: r.startDatetime,
            endDatetime: r.endDatetime,
            checkIn: dayText(r.startDatetime),
            checkOut: dayText(r.endDatetime),
            nights: hotel ? nightsBetween(r.startDatetime, r.endDatetime) : null,
            ...kindOf(r, hotel),
            partySize: r.partySize,
            room: roomById.get(r.serviceItemId) || null,
            amountGhs: r.currency === 'GHS' ? ghs2(r.amountGhs) : null,
            note: r.customerNotes || null,
            otherDates: otherDatesOf(r),
            createdAt: r.createdAt,
        };
    }).sort((a, b) => a.answerBy - b.answerBy);
    return {
        count: waiting.length,
        forYou: waiting.filter((w) => w.waitingFor === 'BUSINESS').length,
        waiting,
    };
}

/**
 * One reminder for each deadline: half an hour before it, or in the last third
 * of a short window, so a request with little time is not reminded at once.
 * The claim is written with the deadline it is for, so two servers send one,
 * and a new deadline (the guest said no to other dates) gets its own.
 */
async function sweepAnswerReminders(prisma, { notificationService = null, io = null, now = new Date() } = {}) {
    const result = { scanned: 0, reminded: 0, errors: 0 };
    const rows = await prisma.reservation.findMany({
        where: { status: 'PENDING', createdAt: { gt: new Date(now.getTime() - 30 * 24 * 60 * MINUTE) } },
        select: { ...SELECT, businessProfile: { select: { category: true } } },
        orderBy: { createdAt: 'asc' },
        take: SCAN,
    });
    result.scanned = rows.length;
    const app = notices.asApp({ prisma, notificationService, io });
    for (const r of rows) {
        try {
            if (r.escrow?.status === 'DRAFT') continue;
            const hotel = isHotel(r.businessProfile);
            const acceptMinutes = hotel ? await settings.resolveMinutes(prisma, 'stay.merchantAcceptMinutes', r.businessProfileId) : null;
            const deadline = answerDeadline(r, { hotel, acceptMinutes });
            const waiting = waitsFor(r);
            const opened = Math.max(time(r.createdAt), time(r.counterProposedAt), time(r.metadata?.offerAnsweredAt));
            const left = deadline.getTime() - now.getTime();
            if (left <= 0 || left > Math.min(REMIND_BEFORE_MS, (deadline.getTime() - opened) / 3)) continue;
            const claim = `${waiting}:${deadline.toISOString()}`;
            const claimed = await prisma.$executeRaw`
                UPDATE "Reservation"
                SET "metadata" = jsonb_set(CASE WHEN jsonb_typeof("metadata") = 'object' THEN "metadata" ELSE '{}'::jsonb END, '{answerReminder}', to_jsonb(${claim}::text))
                WHERE "id" = ${r.id} AND "status" = 'PENDING' AND ("metadata"->>'answerReminder') IS DISTINCT FROM ${claim}`;
            if (claimed !== 1) continue;
            await notices.timeRunningOut(app, r.id, { waitingFor: waiting, minutesLeft: Math.max(1, Math.round(left / MINUTE)) });
            result.reminded += 1;
        } catch (err) {
            result.errors += 1;
            logger.warn({ err, reservationId: r.id }, '[reservationWaiting] reminder failed');
        }
    }
    return result;
}

module.exports = { answerDeadline, waitsFor, waitingFor, sweepAnswerReminders, REMIND_BEFORE_MS };
