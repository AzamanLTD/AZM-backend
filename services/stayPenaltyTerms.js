// services/stayPenaltyTerms.js
// =============================================================================
// Hotel cancellation and no-show terms for stays paid in the app.
//
// Owner decision (28 Nov 2026): each hotel decides its own terms; the most any
// hotel may keep is set by Azaman in the admin portal's Fee Lab, because it
// changes with the country and the market.
//
//   Platform limits (Fee Lab, AdminMoneySettingRevision, basis points):
//     stayPenalty.maxLateCancelBps   most a hotel may keep when a guest cancels late
//     stayPenalty.maxNoShowBps       most a hotel may keep when a guest does not show
//   Hotel terms (business portal, businessMeta.stayPenalties):
//     lateCancelHours   a cancellation this close to check-in is "late" (0 = never)
//     lateCancelBps     share of the stay price the hotel keeps on a late cancel
//     noShowBps         share the hotel keeps when the guest does not show
//
// The terms in force when the guest pays are copied onto the booking
// (reservation.metadata.stayTerms, and noShowPenaltyPct for the no-show
// path). Later changes, by the hotel or by Azaman, never touch a stay already
// paid for. Shares apply to the stay price, never the Azaman fee.
//
// The guest must have seen them: the payment carries the terms the app showed
// and is refused when they differ (as a changed price is). The window counts
// back from the start of the check-in day (00:00 UTC, Ghana time), and the
// terms carry that exact moment (lateFrom) so the guest sees the real cutoff.
// From the check-in day itself, cancelling costs the larger of the late and
// no-show shares: a guest who will not arrive cannot avoid the no-show share
// by cancelling on the day.
// =============================================================================

const LIMIT_KEYS = Object.freeze({
    LATE_CANCEL: 'stayPenalty.maxLateCancelBps',
    NO_SHOW: 'stayPenalty.maxNoShowBps',
});
// Until Azaman sets them in the Fee Lab: 10% each (the business-wide
// penalty policy's default customer no-show share).
const DEFAULT_LIMITS = Object.freeze({ maxLateCancelBps: 1000, maxNoShowBps: 1000 });
const MAX_LATE_CANCEL_HOURS = 168; // a week: a window, not a money value

const _obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
const _int = (v) => (Number.isInteger(v) ? v : (typeof v === 'string' && /^\d+$/.test(v.trim()) ? Number(v.trim()) : null));
const fail = (status, code, message, detail) => Object.assign(new Error(message), { httpStatus: status, code, detail });

/** The platform limits in force (Fee Lab revisions; defaults when unset). */
async function readLimits(db, now = new Date()) {
    const out = { ...DEFAULT_LIMITS };
    if (!db || !db.adminMoneySettingRevision) return out;
    const rows = await db.adminMoneySettingRevision.findMany({
        where: { key: { in: Object.values(LIMIT_KEYS) }, effectiveAt: { lte: now } },
        orderBy: [{ effectiveAt: 'desc' }, { createdAt: 'desc' }],
    });
    const seen = new Set();
    for (const r of rows) {
        if (seen.has(r.key)) continue;
        seen.add(r.key);
        if (r.kind !== 'bps' || !Number.isInteger(r.valueInt) || r.valueInt < 0 || r.valueInt > 10000) continue;
        if (r.key === LIMIT_KEYS.LATE_CANCEL) out.maxLateCancelBps = r.valueInt;
        if (r.key === LIMIT_KEYS.NO_SHOW) out.maxNoShowBps = r.valueInt;
    }
    return out;
}

/** The hotel's own terms as stored (no limits applied). Default: none. */
function hotelTerms(businessProfile) {
    const p = _obj(_obj(businessProfile && businessProfile.businessMeta).stayPenalties);
    const hours = _int(p.lateCancelHours);
    const late = _int(p.lateCancelBps);
    const noShow = _int(p.noShowBps);
    return {
        lateCancelHours: hours != null && hours >= 0 && hours <= MAX_LATE_CANCEL_HOURS ? hours : 0,
        lateCancelBps: late != null && late >= 0 && late <= 10000 ? late : 0,
        noShowBps: noShow != null && noShow >= 0 && noShow <= 10000 ? noShow : 0,
    };
}

/** The terms a guest paying now would get: the hotel's, within the limits. */
function effectiveTerms(terms, limits) {
    const late = Math.min(terms.lateCancelBps, limits.maxLateCancelBps);
    return {
        lateCancelHours: late > 0 ? terms.lateCancelHours : 0,
        lateCancelBps: terms.lateCancelHours > 0 ? late : 0,
        noShowBps: Math.min(terms.noShowBps, limits.maxNoShowBps),
    };
}

/**
 * What a stay paid now carries (copied onto the reservation). With the stay's
 * start, lateFrom is the exact moment a cancellation becomes late.
 */
async function termsForBooking(db, businessProfile, now = new Date(), { startDatetime = null } = {}) {
    const limits = await readLimits(db, now);
    const t = effectiveTerms(hotelTerms(businessProfile), limits);
    const start = startDatetime ? new Date(startDatetime).getTime() : NaN;
    return {
        ...t,
        ...(Number.isFinite(start) && t.lateCancelBps > 0
            ? { lateFrom: new Date(start - t.lateCancelHours * 3600 * 1000).toISOString() } : {}),
        capturedAt: new Date(now).toISOString(),
    };
}

/** True when the terms charge nothing at all (nothing to show or agree to). */
const chargesNothing = (t) => !t || ((t.lateCancelBps || 0) === 0 && (t.noShowBps || 0) === 0);

/** The terms the app showed are the terms in force (the three numbers). */
function termsMatch(expected, terms) {
    if (!expected || typeof expected !== 'object') return false;
    return ['lateCancelHours', 'lateCancelBps', 'noShowBps']
        .every((k) => _int(expected[k]) === (terms[k] || 0));
}

/** The terms copied onto a paid stay, or null for a booking made before. */
function bookingTerms(reservation) {
    const t = _obj(_obj(reservation && reservation.metadata).stayTerms);
    if (!Object.keys(t).length) return null;
    return {
        lateCancelHours: _int(t.lateCancelHours) || 0,
        lateCancelBps: _int(t.lateCancelBps) || 0,
        noShowBps: _int(t.noShowBps) || 0,
    };
}

/** True when cancelling now is "late" under the booking's terms. */
function isLateCancellation(terms, startDatetime, now = Date.now()) {
    if (!terms || terms.lateCancelBps <= 0 || terms.lateCancelHours <= 0 || !startDatetime) return false;
    const start = new Date(startDatetime).getTime();
    return Number.isFinite(start) && now >= start - terms.lateCancelHours * 3600 * 1000;
}

/**
 * The share (basis points) the hotel keeps if the guest cancels now: 0 before
 * the late window; the late share inside it; from the check-in day, the larger
 * of the late and no-show shares.
 */
function cancellationShareBps(terms, startDatetime, now = Date.now()) {
    if (!terms || !startDatetime) return 0;
    const start = new Date(startDatetime).getTime();
    if (!Number.isFinite(start)) return 0;
    if (now >= start) return Math.max(terms.lateCancelBps || 0, terms.noShowBps || 0);
    return isLateCancellation(terms, startDatetime, now) ? terms.lateCancelBps : 0;
}

/** The hotel saves its terms; each share must be within the platform limit. */
async function setHotelTerms(prisma, { businessProfileId, lateCancelHours, lateCancelBps, noShowBps, now = new Date() }) {
    const hours = _int(lateCancelHours);
    const late = _int(lateCancelBps);
    const noShow = _int(noShowBps);
    if (hours == null || hours < 0 || hours > MAX_LATE_CANCEL_HOURS) {
        throw fail(400, 'INVALID_WINDOW', `The late-cancellation window is 0 to ${MAX_LATE_CANCEL_HOURS} hours before check-in.`);
    }
    if (late == null || late < 0 || noShow == null || noShow < 0) {
        throw fail(400, 'INVALID_SHARE', 'Shares are whole basis points (100 = 1%).');
    }
    const limits = await readLimits(prisma, now);
    if (late > limits.maxLateCancelBps) {
        throw fail(422, 'ABOVE_LIMIT', `A hotel can keep at most ${limits.maxLateCancelBps / 100}% on a late cancellation.`, { max: limits.maxLateCancelBps });
    }
    if (noShow > limits.maxNoShowBps) {
        throw fail(422, 'ABOVE_LIMIT', `A hotel can keep at most ${limits.maxNoShowBps / 100}% on a no-show.`, { max: limits.maxNoShowBps });
    }
    const terms = { lateCancelHours: hours, lateCancelBps: late, noShowBps: noShow };
    // Lock and re-read the row: other settings live in the same JSON, and an
    // unlocked read-merge-write would silently undo a concurrent change.
    await prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT id FROM "BusinessProfile" WHERE "id" = ${businessProfileId} FOR UPDATE`;
        const business = await tx.businessProfile.findUnique({ where: { id: businessProfileId }, select: { businessMeta: true } });
        if (!business) throw fail(404, 'NOT_FOUND', 'Business not found.');
        await tx.businessProfile.update({
            where: { id: businessProfileId },
            data: { businessMeta: { ..._obj(business.businessMeta), stayPenalties: { ...terms, updatedAt: new Date(now).toISOString() } } },
        });
    });
    return { terms, limits };
}

module.exports = {
    LIMIT_KEYS, DEFAULT_LIMITS, MAX_LATE_CANCEL_HOURS,
    readLimits, hotelTerms, effectiveTerms, termsForBooking, bookingTerms, isLateCancellation, setHotelTerms,
    cancellationShareBps, termsMatch, chargesNothing,
};
