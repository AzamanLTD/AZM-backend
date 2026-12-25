// services/reservationView.js
// =============================================================================
// How a reservation reads to people: whose it is, which dates, and what was
// offered to the guest. Shared by the guest's answer, the business's lists and
// the notices, so all of them say the same.
// =============================================================================
'use strict';

const { Prisma } = require('@prisma/client');

const _obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
const DAY_MS = 86400000;
const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;

const ghs2 = (v) => (v == null ? null : new Prisma.Decimal(String(v)).toFixed(2));
const dayText = (d) => new Date(d).toISOString().slice(0, 10);
const dayWords = (d) => new Date(d).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });
const timeWords = (d) => new Date(d).toISOString().slice(11, 16);
const isHotel = (business) => business?.category === 'HOSPITALITY';

/** Whole nights between two moments, by their calendar days. */
function nightsBetween(start, end) {
    const day = (d) => { const x = new Date(d); return Date.UTC(x.getUTCFullYear(), x.getUTCMonth(), x.getUTCDate()); };
    return Math.max(0, Math.round((day(end) - day(start)) / DAY_MS));
}

/** "12 Jan to 14 Jan, 2 nights" for a stay; "12 Jan at 14:00" for anything else. */
function whenWords({ start, end, hotel }) {
    if (!hotel) return `${dayWords(start)} at ${timeWords(start)}`;
    const nights = nightsBetween(start, end);
    return `${dayWords(start)} to ${dayWords(end)}, ${nights} ${nights === 1 ? 'night' : 'nights'}`;
}

/** Who is coming: their account, or the name and phone the desk wrote down. */
function guestOf(r) {
    if (r.customerId == null && !r.customer) {
        return { name: r.guestName || null, phone: r.guestPhone || null, hasAzaman: false, profilePictureUrl: null };
    }
    return {
        name: r.customer?.username || null,
        phone: r.customer?.phoneNumber || null,
        hasAzaman: true,
        profilePictureUrl: r.customer?.profilePictureUrl || null,
    };
}

/**
 * A row for the business, with `guest`. Older portals read customer.username,
 * so a guest without an account is named there too, with no account id.
 */
const withGuest = (r) => ({ ...r, customer: r.customer || (r.customerId == null ? { id: null, username: r.guestName } : r.customer), guest: guestOf(r) });

/** The hotel's own times, "14:00" or null when it never said. */
function hotelTimes(business) {
    const meta = _obj(business?.businessMeta);
    const time = (v) => (typeof v === 'string' && HHMM.test(v.trim()) ? v.trim() : null);
    return { checkInTime: time(meta.checkInTime), checkOutTime: time(meta.checkOutTime) };
}

/** The other dates the business offered, waiting for the guest's yes or no; or null. */
function otherDatesOf(r) {
    if (!r.proposedStartDatetime || !['PENDING', 'CONFIRMED'].includes(r.status)) return null;
    const start = r.proposedStartDatetime;
    const end = r.proposedEndDatetime
        || new Date(new Date(start).getTime() + (new Date(r.endDatetime) - new Date(r.startDatetime)));
    const offer = _obj(_obj(r.metadata).offer);
    return {
        startDatetime: start,
        endDatetime: end,
        checkIn: dayText(start),
        checkOut: dayText(end),
        nights: nightsBetween(start, end),
        // The price of those dates, when the hotel's own rates give one.
        priceGhs: offer.amountGhs ?? null,
        message: r.counterProposeMessage || null,
        offeredAt: r.counterProposedAt || null,
        answerBy: r.status === 'PENDING' ? (r.expiresAt || null) : null,
    };
}

module.exports = { isHotel, nightsBetween, whenWords, dayWords, dayText, timeWords, ghs2, guestOf, withGuest, hotelTimes, otherDatesOf, HHMM };
