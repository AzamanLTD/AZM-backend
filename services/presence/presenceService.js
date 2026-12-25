// services/presence/presenceService.js
// =============================================================================
// Presence for the app: "You're at <venue>" for a customer, "Working at
// <venue>" for staff.
//
// THE FLOW
//   1. challenge — the server issues { challengeId, nonce }. The nonce goes to
//      the app once; only its SHA-256 is stored.
//   2. resolve — the app returns the nonce with what it observed (beacon keys
//      with a coarse strength bucket, optional GPS). The server consumes the
//      challenge atomically (one use, the same person, before it expires) and
//      places the person, strongest evidence first:
//        a. BEACON       — a live beacon registered to an active location;
//        b. VENUE_SIGNAL — something the person already did there: an open
//                          dine-in tab, a checked-in stay, a clocked-in shift;
//        c. GPS          — within GPS_RADIUS_M of an active location, with a
//                          fix no worse than GPS_MAX_ACCURACY_M.
//      The best match opens (or refreshes) ONE presence session; the person's
//      other open sessions end.
//   3. me / end — the app reads or ends its session.
//
// RULES
//   • Everything is behind GlobalSettings.presenceEnabled (presenceFlag.js).
//   • Nothing happens without consent: PresencePreference.nearbyDiscovery on
//     with consentVersion >= CONSENT_VERSION.
//   • The presence token is context only. It never authorises a payment and
//     is stored hashed.
//   • Signal strength is a hint for ordering, never a distance.
//   • A STAFF session is opened only for the business's owner or one of its
//     ACTIVE employees; anyone else at the venue is a CUSTOMER.
// =============================================================================
'use strict';

const crypto = require('crypto');
const { canonicalBeaconKey } = require('./beaconKey');
const { testingTag } = require('../testingBusiness');
const { startOfUtcDay } = require('../hotelPricingService');

const CONSENT_VERSION = 1;
const CHALLENGE_TTL_MS = 120 * 1000;
const CHALLENGE_WINDOW_MS = 10 * 60 * 1000;
const MAX_OPEN_CHALLENGES = 12;
const MAX_OBSERVATIONS = 20;
const OBSERVATION_MAX_AGE_MS = 5 * 60 * 1000;
const OBSERVATION_MAX_SKEW_MS = 60 * 1000;
const GPS_RADIUS_M = 75;
const GPS_MAX_ACCURACY_M = 100;
const MAX_CANDIDATES = 5;
const SHIFT_LOOKBACK_MS = 16 * 60 * 60 * 1000;
const TAB_LOOKBACK_MS = 12 * 60 * 60 * 1000;
const STAY_GRACE_MS = 24 * 60 * 60 * 1000;
const ACTIVE_TAB_STATUSES = ['OPEN', 'FINALIZED'];
const MAX_EVENTS = 50;

// How long a session stays open without a rescan.
const SESSION_TTL_MS = Object.freeze({
    CUSTOMER: { BEACON: 15 * 60 * 1000, VENUE_SIGNAL: 30 * 60 * 1000, GPS: 10 * 60 * 1000 },
    STAFF: { BEACON: 2 * 60 * 60 * 1000, VENUE_SIGNAL: 2 * 60 * 60 * 1000, GPS: 60 * 60 * 1000 },
});

const BUCKET_SCORE = Object.freeze({ STRONG: 3, NEAR: 2, FAR: 1 });
const BUCKET_HINT = Object.freeze({ STRONG: 'Very close', NEAR: 'Nearby', FAR: 'In the area' });

const EVENT_TYPES = new Set([
    'BEACON_OBSERVED',
    'PRESENCE_RESOLVED',
    'STOREFRONT_CANDIDATE_SHOWN',
    'STOREFRONT_SELECTED',
    'STOREFRONT_DISMISSED',
    'STOREFRONT_OPENED',
    'UNKNOWN_BEACON_OBSERVED',
]);

const PAYABLE_CATEGORIES = new Set(['RETAIL', 'FOOD_BEVERAGE', 'HOSPITALITY']);

class PresenceError extends Error {
    constructor(httpStatus, code, message) {
        super(message);
        this.httpStatus = httpStatus;
        this.code = code;
    }
}

const sha256 = (text) => crypto.createHash('sha256').update(String(text), 'utf8').digest('hex');
const isUuidLike = (v) => typeof v === 'string' && v.length > 0 && v.length <= 64 && /^[A-Za-z0-9_-]+$/.test(v);

// ── Preferences ─────────────────────────────────────────────────────────────

const PREF_DEFAULTS = Object.freeze({
    nearbyDiscovery: false,
    notifications: false,
    personalisation: false,
    shareWithVenue: false,
    consentVersion: 0,
    consentedAt: null,
});

function preferenceView(row) {
    if (!row) return { ...PREF_DEFAULTS };
    return {
        nearbyDiscovery: row.nearbyDiscovery === true,
        notifications: row.notifications === true,
        personalisation: row.personalisation === true,
        shareWithVenue: row.shareWithVenue === true,
        consentVersion: Number(row.consentVersion) || 0,
        consentedAt: row.consentedAt ? new Date(row.consentedAt).toISOString() : null,
    };
}

async function getPreferences(prisma, userId) {
    const row = await prisma.presencePreference.findUnique({ where: { userId } });
    return preferenceView(row);
}

const hasConsent = (prefs) => prefs.nearbyDiscovery === true && prefs.consentVersion >= CONSENT_VERSION;

async function savePreferences(prisma, userId, body = {}) {
    const flags = {};
    for (const key of ['nearbyDiscovery', 'notifications', 'personalisation', 'shareWithVenue']) {
        if (body[key] !== undefined && typeof body[key] !== 'boolean') {
            throw new PresenceError(400, 'VALIDATION', `${key} must be true or false.`);
        }
        flags[key] = body[key] === true;
    }
    const anyOn = Object.values(flags).some(Boolean);
    const version = Number.isInteger(body.consentVersion) ? body.consentVersion : 0;
    if (anyOn && version < CONSENT_VERSION) {
        throw new PresenceError(400, 'CONSENT_REQUIRED', 'Agree to the current presence terms before switching presence on.');
    }
    const existing = await prisma.presencePreference.findUnique({ where: { userId } });
    // The server stamps consent. A person who keeps agreeing to the same
    // version keeps the first stamp; agreeing to a newer one restamps it.
    let consentVersion = existing ? existing.consentVersion : 0;
    let consentedAt = existing ? existing.consentedAt : null;
    if (anyOn && (version > consentVersion || !consentedAt)) {
        consentVersion = Math.min(version, CONSENT_VERSION);
        consentedAt = new Date();
    }
    const data = { ...flags, consentVersion, consentedAt };
    const row = await prisma.presencePreference.upsert({
        where: { userId },
        create: { userId, ...data },
        update: data,
    });
    if (!flags.nearbyDiscovery) await endSessions(prisma, userId);
    return preferenceView(row);
}

async function requireConsent(prisma, userId) {
    const prefs = await getPreferences(prisma, userId);
    if (!hasConsent(prefs)) {
        throw new PresenceError(403, 'CONSENT_REQUIRED', 'Turn on nearby discovery in the app first.');
    }
    return prefs;
}

// ── Challenge ───────────────────────────────────────────────────────────────

async function issueChallenge(prisma, userId, { now = new Date() } = {}) {
    await requireConsent(prisma, userId);
    const since = new Date(now.getTime() - CHALLENGE_WINDOW_MS);
    const open = await prisma.presenceChallenge.count({
        where: { userId, consumedAt: null, createdAt: { gte: since } },
    });
    if (open >= MAX_OPEN_CHALLENGES) {
        throw new PresenceError(429, 'TOO_MANY_CHALLENGES', 'Too many presence checks. Try again in a few minutes.');
    }
    // Housekeeping: a person's challenges older than a day are of no use.
    await prisma.presenceChallenge.deleteMany({
        where: { userId, createdAt: { lt: new Date(now.getTime() - 24 * 60 * 60 * 1000) } },
    });
    const nonce = crypto.randomBytes(32).toString('base64url');
    const expiresAt = new Date(now.getTime() + CHALLENGE_TTL_MS);
    const row = await prisma.presenceChallenge.create({
        data: { userId, nonceHash: sha256(nonce), expiresAt },
        select: { id: true, expiresAt: true },
    });
    return { challengeId: row.id, nonce, expiresAt: row.expiresAt.toISOString() };
}

/** One use, the same person, before expiry, with the nonce that was issued. */
async function consumeChallenge(prisma, userId, challengeId, nonce, now) {
    if (!isUuidLike(challengeId) || typeof nonce !== 'string' || nonce.length < 16 || nonce.length > 128) {
        throw new PresenceError(409, 'CHALLENGE_INVALID', 'This presence check has expired. Try again.');
    }
    const { count } = await prisma.presenceChallenge.updateMany({
        where: {
            id: challengeId,
            userId,
            consumedAt: null,
            expiresAt: { gt: now },
            nonceHash: sha256(nonce),
        },
        data: { consumedAt: now },
    });
    if (count !== 1) {
        throw new PresenceError(409, 'CHALLENGE_INVALID', 'This presence check has expired. Try again.');
    }
}

// ── Input parsing ───────────────────────────────────────────────────────────

function parseObservations(raw, now) {
    if (raw === undefined || raw === null) return { observations: [], unknownShape: 0 };
    if (!Array.isArray(raw)) throw new PresenceError(400, 'VALIDATION', 'observations must be a list.');
    if (raw.length > MAX_OBSERVATIONS) {
        throw new PresenceError(400, 'VALIDATION', `At most ${MAX_OBSERVATIONS} observations.`);
    }
    const byKey = new Map();
    let unknownShape = 0;
    for (const o of raw) {
        if (!o || typeof o !== 'object') { unknownShape += 1; continue; }
        const key = canonicalBeaconKey(o.beaconKey);
        const bucket = String(o.rssiBucket || '').toUpperCase();
        if (!key || !BUCKET_SCORE[bucket]) { unknownShape += 1; continue; }
        const observedAt = new Date(o.observedAt);
        const age = now.getTime() - observedAt.getTime();
        if (Number.isNaN(observedAt.getTime()) || age > OBSERVATION_MAX_AGE_MS || age < -OBSERVATION_MAX_SKEW_MS) {
            continue; // stale or from the future: not evidence of being here now
        }
        const sampleCount = Number.isInteger(o.sampleCount) && o.sampleCount > 0 ? Math.min(o.sampleCount, 1000) : 1;
        const prev = byKey.get(key);
        if (!prev || BUCKET_SCORE[bucket] > BUCKET_SCORE[prev.bucket]
            || (BUCKET_SCORE[bucket] === BUCKET_SCORE[prev.bucket] && sampleCount > prev.sampleCount)) {
            byKey.set(key, { beaconKey: key, bucket, sampleCount });
        }
    }
    return { observations: [...byKey.values()], unknownShape };
}

function parseGps(raw) {
    if (raw === undefined || raw === null) return null;
    if (typeof raw !== 'object') throw new PresenceError(400, 'VALIDATION', 'gps must be { lat, lng, accuracyM }.');
    const lat = Number(raw.lat);
    const lng = Number(raw.lng);
    const accuracyM = raw.accuracyM === undefined || raw.accuracyM === null ? null : Number(raw.accuracyM);
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
        throw new PresenceError(400, 'VALIDATION', 'gps.lat and gps.lng must be valid coordinates.');
    }
    if (accuracyM !== null && (!Number.isFinite(accuracyM) || accuracyM < 0)) {
        throw new PresenceError(400, 'VALIDATION', 'gps.accuracyM must be a positive number of metres.');
    }
    return { lat, lng, accuracyM };
}

function distanceMetres(a, b) {
    const R = 6371000;
    const toRad = (d) => (d * Math.PI) / 180;
    const dLat = toRad(b.lat - a.lat);
    const dLng = toRad(b.lng - a.lng);
    const h = Math.sin(dLat / 2) ** 2
        + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(h));
}

const usableGps = (gps) => gps && (gps.accuracyM === null || gps.accuracyM <= GPS_MAX_ACCURACY_M);
// An outlet without GPS has no point: null, never (0, 0).
const locationPoint = (loc) => (loc.latitude === null || loc.latitude === undefined
    || loc.longitude === null || loc.longitude === undefined
    ? null
    : { lat: Number(loc.latitude), lng: Number(loc.longitude) });

// ── Who is this person to a business? ───────────────────────────────────────

async function workplacesOf(prisma, userId) {
    const [owned, employments] = await Promise.all([
        prisma.businessProfile.findMany({ where: { userId }, select: { id: true } }),
        prisma.businessEmployee.findMany({
            where: { userId, status: 'ACTIVE' },
            select: { id: true, businessProfileId: true, role: true, title: true },
        }),
    ]);
    const map = new Map();
    for (const e of employments) map.set(e.businessProfileId, { employeeId: e.id, role: e.role, title: e.title || null });
    for (const b of owned) map.set(b.id, { employeeId: null, role: 'OWNER', title: null });
    return map;
}

async function openShiftsOf(prisma, userId, now) {
    return prisma.shift.findMany({
        where: {
            userId,
            status: 'CLOCKED_IN',
            clockInTime: { gte: new Date(now.getTime() - SHIFT_LOOKBACK_MS) },
            clockOutTime: null,
        },
        select: { id: true, businessProfileId: true, locationId: true, clockInTime: true },
        orderBy: { clockInTime: 'desc' },
    });
}

// ── Location rows ───────────────────────────────────────────────────────────

const LOCATION_SELECT = {
    id: true,
    label: true,
    latitude: true,
    longitude: true,
    isActive: true,
    isPrimary: true,
    businessProfileId: true,
    businessProfile: {
        select: {
            id: true, bizId: true, businessName: true, isTesting: true, logoUrl: true, category: true,
            isSuspended: true, isPausedByOwner: true,
        },
    },
};

const servesPresence = (loc) => loc && loc.isActive && loc.businessProfile && !loc.businessProfile.isSuspended;

async function primaryLocation(prisma, businessProfileId) {
    const rows = await prisma.businessLocation.findMany({
        where: { businessProfileId, isActive: true },
        select: LOCATION_SELECT,
        orderBy: [{ isPrimary: 'desc' }, { createdAt: 'asc' }],
        take: 1,
    });
    return rows[0] || null;
}

// ── Candidate building ──────────────────────────────────────────────────────

function candidateView(loc, { matchedBy, bucket = null, zone = null, floor = null, gpsCorroboration = false, hint = null }) {
    const b = loc.businessProfile;
    const category = b.category || 'OTHER';
    return {
        locationId: loc.id,
        businessId: b.id,
        bizId: b.bizId,
        businessName: b.businessName,
        ...testingTag(b),
        branchName: loc.label,
        logoUrl: b.logoUrl || null,
        floor: floor || null,
        zone: zone || null,
        proximityHint: hint || (bucket ? BUCKET_HINT[bucket] : null),
        storefrontMode: PAYABLE_CATEGORIES.has(category) ? 'CATALOGUE_AND_PAYMENT' : 'LISTING_ONLY',
        storefrontRoute: `/business/${encodeURIComponent(b.bizId)}`,
        gpsCorroboration: Boolean(gpsCorroboration),
        matchedBy,
        category,
    };
}

async function beaconCandidates(prisma, observations, gps, now) {
    if (!observations.length) return { candidates: [], matchedBeaconIds: [], unknownKeys: 0 };
    const beacons = await prisma.presenceBeacon.findMany({
        where: { beaconKey: { in: observations.map((o) => o.beaconKey) }, retiredAt: null, isActive: true },
        select: {
            id: true, beaconKey: true, zone: true, floor: true,
            location: { select: LOCATION_SELECT },
        },
    });
    const byKey = new Map(beacons.map((b) => [b.beaconKey, b]));
    const perLocation = new Map();
    const matchedBeaconIds = [];
    let unknownKeys = 0;
    for (const o of observations) {
        const beacon = byKey.get(o.beaconKey);
        if (!beacon) { unknownKeys += 1; continue; }
        if (!servesPresence(beacon.location)) continue;
        matchedBeaconIds.push(beacon.id);
        const score = BUCKET_SCORE[o.bucket] * 10000 + o.sampleCount;
        const prev = perLocation.get(beacon.location.id);
        if (!prev || score > prev.score) perLocation.set(beacon.location.id, { score, beacon, bucket: o.bucket });
    }
    const candidates = [...perLocation.values()]
        .sort((a, b) => b.score - a.score)
        .map(({ beacon, bucket, score }) => {
            const loc = beacon.location;
            const point = locationPoint(loc);
            const corroborated = usableGps(gps) && point !== null && distanceMetres(gps, point) <= GPS_RADIUS_M * 2;
            return {
                score,
                view: candidateView(loc, {
                    matchedBy: 'BEACON', bucket, zone: beacon.zone, floor: beacon.floor, gpsCorroboration: corroborated,
                }),
                loc,
                method: 'BEACON',
                signal: 'BEACON',
                beaconId: beacon.id,
            };
        });
    return { candidates, matchedBeaconIds, unknownKeys };
}

/** Something the person already did at a venue that still holds. */
async function venueSignalCandidates(prisma, userId, workplaces, shifts, now) {
    const out = [];
    // Staff: a clocked-in shift at a business they still work for.
    for (const s of shifts) {
        if (!workplaces.has(s.businessProfileId)) continue;
        let loc = null;
        if (s.locationId) {
            loc = await prisma.businessLocation.findUnique({ where: { id: s.locationId }, select: LOCATION_SELECT });
            if (loc && loc.businessProfileId !== s.businessProfileId) loc = null;
        }
        if (!loc) loc = await primaryLocation(prisma, s.businessProfileId);
        if (servesPresence(loc)) {
            out.push({ loc, method: 'VENUE_SIGNAL', signal: 'SHIFT', view: candidateView(loc, { matchedBy: 'VENUE_SIGNAL', hint: 'On shift' }) });
        }
    }
    // Customer: an open dine-in tab.
    const tabs = await prisma.dineInTab.findMany({
        where: {
            customerId: userId,
            status: { in: ACTIVE_TAB_STATUSES },
            openedAt: { gte: new Date(now.getTime() - TAB_LOOKBACK_MS) },
        },
        select: { id: true, businessProfileId: true, locationId: true, tableId: true },
        orderBy: { openedAt: 'desc' },
        take: 3,
    });
    for (const t of tabs) {
        let loc = null;
        if (t.locationId) loc = await prisma.businessLocation.findUnique({ where: { id: t.locationId }, select: LOCATION_SELECT });
        if (!loc && t.tableId) {
            const table = await prisma.businessTable.findUnique({ where: { id: t.tableId }, select: { location: { select: LOCATION_SELECT } } });
            loc = table ? table.location : null;
        }
        if (loc && loc.businessProfileId !== t.businessProfileId) loc = null;
        if (!loc) loc = await primaryLocation(prisma, t.businessProfileId);
        if (servesPresence(loc)) {
            out.push({ loc, method: 'VENUE_SIGNAL', signal: 'DINE_IN_TAB', view: candidateView(loc, { matchedBy: 'VENUE_SIGNAL', hint: 'You have a table here' }) });
        }
    }
    // Customer: a stay they are checked in to.
    const stays = await prisma.reservation.findMany({
        where: {
            customerId: userId,
            status: 'CHECKED_IN',
            // A night stay is stored to midnight of the day they leave; a day
            // stay by its hours. Either way: until that day is over.
            OR: [
                { dayStay: false, endDatetime: { gte: new Date(now.getTime() - STAY_GRACE_MS) } },
                { dayStay: true, endDatetime: { gte: startOfUtcDay(now) } },
            ],
        },
        select: { id: true, businessProfileId: true, locationId: true },
        orderBy: { checkedInAt: 'desc' },
        take: 3,
    });
    for (const r of stays) {
        let loc = null;
        if (r.locationId) loc = await prisma.businessLocation.findUnique({ where: { id: r.locationId }, select: LOCATION_SELECT });
        if (loc && loc.businessProfileId !== r.businessProfileId) loc = null;
        if (!loc) loc = await primaryLocation(prisma, r.businessProfileId);
        if (servesPresence(loc)) {
            out.push({ loc, method: 'VENUE_SIGNAL', signal: 'STAY_CHECKIN', view: candidateView(loc, { matchedBy: 'VENUE_SIGNAL', hint: 'Checked in' }) });
        }
    }
    // One candidate per location, first signal wins.
    const seen = new Set();
    return out.filter((c) => (seen.has(c.loc.id) ? false : seen.add(c.loc.id)));
}

async function gpsCandidates(prisma, gps) {
    if (!usableGps(gps)) return [];
    // A bounding box first (indexed), then the true distance.
    const dLat = GPS_RADIUS_M / 111320;
    const dLng = GPS_RADIUS_M / (111320 * Math.max(Math.cos((gps.lat * Math.PI) / 180), 0.01));
    const rows = await prisma.businessLocation.findMany({
        where: {
            isActive: true,
            latitude: { gte: gps.lat - dLat, lte: gps.lat + dLat },
            longitude: { gte: gps.lng - dLng, lte: gps.lng + dLng },
            businessProfile: { isSuspended: false },
        },
        select: LOCATION_SELECT,
        take: 50,
    });
    return rows
        .map((loc) => ({ loc, point: locationPoint(loc) }))
        .filter((x) => x.point !== null)
        .map((x) => ({ loc: x.loc, d: distanceMetres(gps, x.point) }))
        .filter((x) => x.d <= GPS_RADIUS_M && servesPresence(x.loc))
        .sort((a, b) => a.d - b.d)
        .map(({ loc }) => ({
            loc, method: 'GPS', signal: 'GPS',
            view: candidateView(loc, { matchedBy: 'GPS', gpsCorroboration: true, hint: 'Near you' }),
        }));
}

// ── Sessions ────────────────────────────────────────────────────────────────

const openSessionWhere = (userId, now) => ({ userId, endedAt: null, expiresAt: { gt: now } });

async function endSessions(prisma, userId, { exceptId = null, now = new Date() } = {}) {
    const where = { userId, endedAt: null };
    if (exceptId) where.id = { not: exceptId };
    const { count } = await prisma.presenceSession.updateMany({ where, data: { endedAt: now } });
    return count;
}

async function openSession(prisma, userId, chosen, role, workplace, now) {
    const ttl = SESSION_TTL_MS[role][chosen.method];
    const expiresAt = new Date(now.getTime() + ttl);
    const token = crypto.randomBytes(32).toString('base64url');
    const data = {
        role,
        method: chosen.method,
        signal: chosen.signal,
        beaconId: chosen.beaconId || null,
        employeeId: workplace && workplace.employeeId ? workplace.employeeId : null,
        tokenHash: sha256(token),
        lastSeenAt: now,
        expiresAt,
    };
    // Refresh an open session at the same place in the same role; otherwise a
    // new one. Either way every other open session of this person ends.
    const existing = await prisma.presenceSession.findFirst({
        where: { ...openSessionWhere(userId, now), locationId: chosen.loc.id, role },
        orderBy: { startedAt: 'desc' },
        select: { id: true },
    });
    const session = existing
        ? await prisma.presenceSession.update({ where: { id: existing.id }, data })
        : await prisma.presenceSession.create({
            data: {
                ...data,
                userId,
                businessProfileId: chosen.loc.businessProfileId,
                locationId: chosen.loc.id,
                startedAt: now,
            },
        });
    await endSessions(prisma, userId, { exceptId: session.id, now });
    return { session, token, tokenExpiresAt: expiresAt };
}

async function customerActions(prisma, userId, loc) {
    const b = loc.businessProfile;
    const actions = [];
    if (b.category === 'FOOD_BEVERAGE') actions.push({ type: 'MENU', label: 'See the menu', bizId: b.bizId });
    else actions.push({ type: 'STOREFRONT', label: 'Open the store', bizId: b.bizId });
    const tab = await prisma.dineInTab.findFirst({
        where: { customerId: userId, businessProfileId: b.id, status: { in: ACTIVE_TAB_STATUSES } },
        orderBy: { openedAt: 'desc' },
        select: { id: true, status: true },
    });
    if (tab) {
        actions.push({ type: 'TAB', label: tab.status === 'FINALIZED' ? 'Your bill' : 'Your table', tabId: tab.id });
    }
    if (b.category === 'HOSPITALITY') {
        const stay = await prisma.reservation.findFirst({
            where: { customerId: userId, businessProfileId: b.id, status: 'CHECKED_IN' },
            orderBy: { checkedInAt: 'desc' },
            select: { id: true },
        });
        if (stay) actions.push({ type: 'STAY', label: 'Your stay', reservationId: stay.id });
    }
    if (!tab && (b.category === 'RETAIL' || b.category === 'FOOD_BEVERAGE')) {
        actions.push({ type: 'PAY', label: 'Pay', bizId: b.bizId });
    }
    return actions;
}

async function staffView(prisma, userId, session, now) {
    const workplaces = await workplacesOf(prisma, userId);
    const w = workplaces.get(session.businessProfileId);
    if (!w) return null;
    const shifts = await openShiftsOf(prisma, userId, now);
    const shift = shifts.find((s) => s.businessProfileId === session.businessProfileId
        && (!s.locationId || s.locationId === session.locationId)) || null;
    return {
        employeeId: w.employeeId,
        role: w.role,
        title: w.title,
        onShift: Boolean(shift),
        shiftId: shift ? shift.id : null,
    };
}

async function sessionView(prisma, session, now = new Date()) {
    if (!session) return null;
    const loc = await prisma.businessLocation.findUnique({ where: { id: session.locationId }, select: LOCATION_SELECT });
    if (!loc || !loc.businessProfile) return null;
    const b = loc.businessProfile;
    const isStaff = session.role === 'STAFF';
    return {
        id: session.id,
        role: session.role,
        method: session.method,
        signal: session.signal,
        businessId: b.id,
        bizId: b.bizId,
        businessName: b.businessName,
        ...testingTag(b),
        branchName: loc.label,
        locationId: loc.id,
        category: b.category || 'OTHER',
        logoUrl: b.logoUrl || null,
        startedAt: new Date(session.startedAt).toISOString(),
        lastSeenAt: new Date(session.lastSeenAt).toISOString(),
        expiresAt: new Date(session.expiresAt).toISOString(),
        actions: isStaff ? [] : await customerActions(prisma, session.userId, loc),
        staff: isStaff ? await staffView(prisma, session.userId, session, now) : null,
    };
}

// ── Resolve ─────────────────────────────────────────────────────────────────

// Browsing an observed store must never establish or replace a presence
// session. Only registered device observations qualify here, never GPS or
// a prior booking. The separate resolve route handles explicit check-in.
async function discover(prisma, userId, body = {}, { now = new Date() } = {}) {
    await requireConsent(prisma, userId);
    const { observations } = parseObservations(body.observations, now);
    await consumeChallenge(prisma, userId, body.challengeId, body.nonce, now);
    const beacon = await beaconCandidates(prisma, observations.filter(o => o.sampleCount >= 2), null, now);
    if (beacon.matchedBeaconIds.length) {
        await prisma.presenceBeacon.updateMany({ where: { id: { in: beacon.matchedBeaconIds } }, data: { lastSeenAt: now } });
    }
    return { candidates: beacon.candidates.slice(0, MAX_CANDIDATES).map(c => c.view) };
}

async function resolve(prisma, userId, body = {}, { now = new Date() } = {}) {
    if (!body || typeof body !== 'object') throw new PresenceError(400, 'VALIDATION', 'A JSON body is required.');
    await requireConsent(prisma, userId);
    // Parse before consuming, so a malformed request does not burn the check.
    const { observations } = parseObservations(body.observations, now);
    const gps = parseGps(body.gps);
    await consumeChallenge(prisma, userId, body.challengeId, body.nonce, now);

    const [workplaces, shifts] = await Promise.all([workplacesOf(prisma, userId), openShiftsOf(prisma, userId, now)]);

    const beacon = await beaconCandidates(prisma, observations, gps, now);
    let ranked = beacon.candidates;
    if (!ranked.length) ranked = await venueSignalCandidates(prisma, userId, workplaces, shifts, now);
    if (!ranked.length) ranked = await gpsCandidates(prisma, gps);

    if (beacon.matchedBeaconIds.length) {
        await prisma.presenceBeacon.updateMany({ where: { id: { in: beacon.matchedBeaconIds } }, data: { lastSeenAt: now } });
    }

    if (!ranked.length) {
        return { candidates: [], presenceToken: null, tokenExpiresAt: null, session: null };
    }

    const chosen = ranked[0];
    const workplace = workplaces.get(chosen.loc.businessProfileId) || null;
    const role = workplace ? 'STAFF' : 'CUSTOMER';
    const { session, token, tokenExpiresAt } = await openSession(prisma, userId, chosen, role, workplace, now);

    return {
        candidates: ranked.slice(0, MAX_CANDIDATES).map((c) => c.view),
        presenceToken: token,
        tokenExpiresAt: tokenExpiresAt.toISOString(),
        session: await sessionView(prisma, session, now),
    };
}

async function currentSession(prisma, userId, { now = new Date() } = {}) {
    const session = await prisma.presenceSession.findFirst({
        where: openSessionWhere(userId, now),
        orderBy: { lastSeenAt: 'desc' },
    });
    return sessionView(prisma, session, now);
}

// ── Events ──────────────────────────────────────────────────────────────────

async function recordEvents(prisma, userId, body = {}, { now = new Date() } = {}) {
    await requireConsent(prisma, userId);
    const raw = body && body.events;
    if (!Array.isArray(raw)) throw new PresenceError(400, 'VALIDATION', 'events must be a list.');
    if (raw.length > MAX_EVENTS) throw new PresenceError(400, 'VALIDATION', `At most ${MAX_EVENTS} events per batch.`);
    const rows = [];
    for (const e of raw) {
        if (!e || typeof e !== 'object' || !EVENT_TYPES.has(e.eventType)) {
            throw new PresenceError(400, 'VALIDATION', 'Unknown eventType.');
        }
        const occurredAt = new Date(e.occurredAt);
        if (Number.isNaN(occurredAt.getTime()) || occurredAt.getTime() > now.getTime() + OBSERVATION_MAX_SKEW_MS) {
            throw new PresenceError(400, 'VALIDATION', 'occurredAt must be a time that has passed.');
        }
        const locationId = e.locationId === undefined || e.locationId === null ? null : e.locationId;
        if (locationId !== null && !isUuidLike(locationId)) {
            throw new PresenceError(400, 'VALIDATION', 'locationId is not valid.');
        }
        const iso = occurredAt.toISOString();
        rows.push({
            userId,
            eventType: e.eventType,
            locationId: locationId ? locationId.slice(0, 36) : null,
            occurredAt,
            dedupeKey: `${e.eventType}|${iso}|${locationId || ''}`.slice(0, 160),
        });
    }
    if (!rows.length) return { accepted: 0, duplicates: 0 };
    const { count } = await prisma.presenceEvent.createMany({ data: rows, skipDuplicates: true });
    return { accepted: count, duplicates: rows.length - count };
}

module.exports = {
    CONSENT_VERSION,
    GPS_RADIUS_M,
    GPS_MAX_ACCURACY_M,
    SESSION_TTL_MS,
    PresenceError,
    sha256,
    distanceMetres,
    locationPoint,
    parseObservations,
    parseGps,
    getPreferences,
    savePreferences,
    issueChallenge,
    discover,
    resolve,
    currentSession,
    endSessions,
    recordEvents,
    sessionView,
};
