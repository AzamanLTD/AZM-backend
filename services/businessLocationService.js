// services/businessLocationService.js
// =============================================================================
// AZAMAN — BUSINESS LOCATION SERVICE (Discovery Sprint, 2026-06-20)
//
// Pure service layer. No req/res. All logic here; controllers are thin wrappers.
// Manages branch locations, dine-in tables, and the bounding-box "nearby"
// discovery search. Soft-delete only (isActive=false) — never destroys data.
// =============================================================================
'use strict';

const { Prisma } = require('@prisma/client');
const logger = require('../src/config/logger');
const { openStateAt, cleanWeek } = require('./openStateService');
const { isPresenceEnabled } = require('./presence/presenceFlag');
const { isTesting, withTestingTruth } = require('./testingBusiness');
const { publicBoards } = require('./businessOS/fuelBoardService');

const MAX_GALLERY_URLS = 10;
const MAX_LOCATIONS_PER_BUSINESS = 20;
// A table's QR token (BusinessTable.scanToken) opens tabs at that table. It
// is read only through GET /api/business-os/restaurant/tables/:id/qr, which
// needs restaurant.tables.manage; table lists leave it out.
const TABLE_TOKEN_OMIT = Object.freeze({ scanToken: true });

// GPS is optional on an outlet (an online-only shop or a route office has
// none). Both or neither: a half pair is refused. Empty (undefined, null, "")
// means no coordinates. Returns { latitude, longitude } as numbers or nulls.
const isBlank = (v) => v === undefined || v === null || (typeof v === 'string' && v.trim() === '');
const parseCoordinates = (latitude, longitude) => {
  const noLat = isBlank(latitude); const noLng = isBlank(longitude);
  if (noLat && noLng) return { latitude: null, longitude: null };
  if (noLat || noLng) throw new Error('Give both latitude and longitude, or neither.');
  const lat = parseFloat(latitude); const lng = parseFloat(longitude);
  if (isNaN(lat) || lat < -90 || lat > 90) throw new Error("Invalid latitude.");
  if (isNaN(lng) || lng < -180 || lng > 180) throw new Error("Invalid longitude.");
  return { latitude: lat, longitude: lng };
};

// ── Create Location ──────────────────────────────────────────────────────────
const createLocation = async (prisma, { businessProfileId, label, address, city,
    region, country, latitude, longitude, phoneNumber, operatingHours,
    galleryUrls, isPrimary }) => {

  const { latitude: lat, longitude: lng } = parseCoordinates(latitude, longitude);
  if (isBlank(label)) throw new Error('Give this branch a name.');
  if (isBlank(address)) throw new Error('Give the address of this branch.');

  const count = await prisma.businessLocation.count({ where: { businessProfileId } });
  if (count >= MAX_LOCATIONS_PER_BUSINESS) throw new Error(`Max ${MAX_LOCATIONS_PER_BUSINESS} locations per business.`);

  const cleanGallery = Array.isArray(galleryUrls)
    ? galleryUrls.slice(0, MAX_GALLERY_URLS).map(u => String(u).trim()).filter(Boolean)
    : [];

  return prisma.$transaction(async (tx) => {
    // If isPrimary, demote any existing primary
    if (isPrimary) {
      await tx.businessLocation.updateMany({
        where: { businessProfileId, isPrimary: true },
        data: { isPrimary: false },
      });
    }
    return tx.businessLocation.create({ data: {
      businessProfileId,
      label: String(label).trim().slice(0, 100),
      address: String(address).trim().slice(0, 255),
      city: city ? String(city).slice(0, 100) : null,
      region: region ? String(region).slice(0, 100) : null,
      country: country ? String(country).slice(0, 2) : null,
      latitude: lat,
      longitude: lng,
      phoneNumber: phoneNumber ? String(phoneNumber).slice(0, 20) : null,
      operatingHours: cleanWeek(operatingHours) ?? undefined,
      galleryUrls: cleanGallery.length ? cleanGallery : undefined,
      isPrimary: !!isPrimary,
    }});
  });
};

// Holiday and special hours count from today in Ghana (Africa/Accra, UTC+0);
// @db.Date values compare against midnight UTC of that day.
const DAY_MS = 24 * 60 * 60 * 1000;
const accraToday = (now = new Date()) => {
  const ymd = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Accra', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
  return new Date(`${ymd}T00:00:00.000Z`);
};
const publicHoursException = (e) => ({
  date: e.date instanceof Date ? e.date.toISOString().slice(0, 10) : String(e.date).slice(0, 10),
  isClosed: !!e.isClosed,
  openTime: e.isClosed ? null : (e.openTime ?? null),
  closeTime: e.isClosed ? null : (e.closeTime ?? null),
});

// ── List My Locations ────────────────────────────────────────────────────────
// Each branch also says whether it is open now (openState, as on the map) and
// its special days from today on: { id, date, isClosed, openTime, closeTime, note }.
const listMyLocations = async (prisma, { businessProfileId, now = new Date() }) => {
  const today = accraToday(now);
  const locations = await prisma.businessLocation.findMany({
    where: { businessProfileId },
    // The table QR token is served only by the QR route (tables.manage).
    include: {
      tables: { where: { isActive: true }, omit: TABLE_TOKEN_OMIT, orderBy: { label: "asc" } },
      hoursExceptions: { where: { date: { gte: new Date(today.getTime() - DAY_MS) } }, orderBy: { date: 'asc' }, take: 60 },
    },
    orderBy: [{ isPrimary: "desc" }, { createdAt: "asc" }],
  });
  return locations.map(({ hoursExceptions = [], ...location }) => ({
    ...location,
    openState: openStateAt({ operatingHours: location.operatingHours, hoursExceptions }, now),
    specialDays: hoursExceptions.filter((e) => e.date >= today)
      .map((e) => ({ id: e.id, note: e.note ?? null, ...publicHoursException(e) })),
  }));
};

// ── Get Public Locations (for a business page) ───────────────────────────────
// Holiday and special hours (BusinessLocationHoursException) for the next
// PUBLIC_HOURS_EXCEPTION_DAYS days, starting today in Ghana (Africa/Accra,
// UTC+0), go out read-only as upcomingHoursExceptions:
//   [{ date: 'YYYY-MM-DD', isClosed, openTime, closeTime }]
// The business's own note on an exception is not published: it is written
// in the portal for staff and may hold internal text.
const PUBLIC_HOURS_EXCEPTION_DAYS = 30;
const getPublicLocations = async (prisma, { businessProfileId, now = new Date(), includePreviousDay = false }) => {
  const from = accraToday(now);
  // After midnight yesterday's special opening may still be in effect.
  // Keep it separate so the existing upcoming list remains forward-looking.
  const lower = includePreviousDay ? new Date(from.getTime() - DAY_MS) : from;
  const until = new Date(from.getTime() + PUBLIC_HOURS_EXCEPTION_DAYS * DAY_MS);
  const locations = await prisma.businessLocation.findMany({
    where: { businessProfileId, isActive: true },
    select: {
      id: true, label: true, address: true, city: true, region: true,
      country: true, latitude: true, longitude: true, phoneNumber: true,
      operatingHours: true, galleryUrls: true, isPrimary: true,
      businessProfile: { select: { category: true } },
      tables: { where: { isActive: true }, select: { id: true, label: true } },
      hoursExceptions: {
        where: { date: { gte: lower, lt: until } },
        select: { date: true, isClosed: true, openTime: true, closeTime: true },
        orderBy: { date: 'asc' },
      },
    },
    orderBy: [{ isPrimary: "desc" }, { createdAt: "asc" }],
  });
  const today = from.toISOString().slice(0, 10);
  const previous = lower.toISOString().slice(0, 10);
  const boards = await boardsOf(prisma, locations, now);
  return locations.map(({ hoursExceptions, businessProfile, ...location }) => {
    const days = (hoursExceptions || []).map(publicHoursException);
    return {
      ...location,
      ...(boards.has(location.id) ? { fuel: boards.get(location.id) } : {}),
      ...(includePreviousDay ? { previousHoursException: days.find((d) => d.date === previous) ?? null } : {}),
      upcomingHoursExceptions: days.filter((d) => d.date >= today),
    };
  });
};

// What each fuel station says it has (services/businessOS/fuelBoardService.js).
// A place that is not a fuel station has no board at all. A board that cannot
// be read is an empty one: the station is still on the map.
const boardsOf = async (prisma, locations, now) => {
  const ids = locations.filter((l) => l.businessProfile && l.businessProfile.category === 'FUEL').map((l) => l.id);
  if (!ids.length) return new Map();
  try {
    return await publicBoards(prisma, ids, now);
  } catch (err) {
    logger.warn({ err: err && err.message }, '[fuel] boards could not be read');
    return new Map(ids.map((id) => [id, []]));
  }
};

// ── Update Location ──────────────────────────────────────────────────────────
const UPDATABLE_LOCATION_FIELDS = new Set([
  'label','address','city','region','country','phoneNumber',
  'operatingHours','galleryUrls','isPrimary','isActive'
]);
// Coordinates are updated as a pair (both numbers, or both empty to clear).
const COORDINATE_FIELDS = ['latitude', 'longitude'];

const updateLocation = async (prisma, { businessProfileId, locationId, updates }) => {
  const location = await prisma.businessLocation.findFirst({
    where: { id: locationId, businessProfileId },
  });
  if (!location) throw new Error('Location not found or not owned by this business.');

  const data = {};
  const touchesCoordinates = COORDINATE_FIELDS.some((k) => updates && Object.prototype.hasOwnProperty.call(updates, k));
  if (touchesCoordinates) {
    // Changing one coordinate alone would leave a half pair: both must be said.
    Object.assign(data, parseCoordinates(updates.latitude, updates.longitude));
  }
  for (const [key, value] of Object.entries(updates || {})) {
    if (!UPDATABLE_LOCATION_FIELDS.has(key)) continue;
    if (key === 'galleryUrls') {
      data.galleryUrls = Array.isArray(value)
        ? value.slice(0, MAX_GALLERY_URLS).map(u => String(u).trim()).filter(Boolean)
        : null;
      continue;
    }
    if (key === 'operatingHours') { data.operatingHours = cleanWeek(value) ?? Prisma.DbNull; continue; }
    if (key === 'label' && isBlank(value)) throw new Error('Give this branch a name.');
    if (key === 'address' && isBlank(value)) throw new Error('Give the address of this branch.');
    data[key] = value;
  }
  if (Object.keys(data).length === 0) throw new Error("No valid fields to update.");

  return prisma.$transaction(async (tx) => {
    if (data.isPrimary === true) {
      await tx.businessLocation.updateMany({
        where: { businessProfileId, isPrimary: true, NOT: { id: locationId } },
        data: { isPrimary: false },
      });
    }
    return tx.businessLocation.update({ where: { id: locationId }, data });
  });
};

// ── Delete Location ──────────────────────────────────────────────────────────
const deleteLocation = async (prisma, { businessProfileId, locationId }) => {
  const loc = await prisma.businessLocation.findFirst({ where: { id: locationId, businessProfileId } });
  if (!loc) throw new Error('Location not found.');
  // Soft-delete: set isActive=false rather than destroying data
  return prisma.businessLocation.update({
    where: { id: locationId },
    data: { isActive: false },
  });
};

// ── Create Table ─────────────────────────────────────────────────────────────
const createTable = async (prisma, { businessProfileId, locationId, label }) => {
  const loc = await prisma.businessLocation.findFirst({
    where: { id: locationId, businessProfileId },
  });
  if (!loc) throw new Error('Location not found or not owned by this business.');
  const cleanLabel = String(label || "").trim().slice(0, 50);
  if (!cleanLabel) throw new Error("Table label is required.");
  // A table that was taken away keeps its row (old orders point at it), so the
  // same name brings that one back, with the code already printed for it.
  const back = await prisma.businessTable.updateMany({ where: { locationId, label: cleanLabel, isActive: false }, data: { isActive: true } });
  if (back.count === 1) {
    return prisma.businessTable.findUnique({ where: { locationId_label: { locationId, label: cleanLabel } }, omit: TABLE_TOKEN_OMIT });
  }
  // @@unique([locationId, label]) enforces no duplicates at DB level.
  // Catch P2002 in the controller and return a clear 409 message.
  return prisma.businessTable.create({ data: { locationId, label: cleanLabel }, omit: TABLE_TOKEN_OMIT });
};

// ── List Tables ──────────────────────────────────────────────────────────────
const listTables = async (prisma, { businessProfileId, locationId }) => {
  const loc = await prisma.businessLocation.findFirst({ where: { id: locationId, businessProfileId } });
  if (!loc) throw new Error('Location not found.');
  return prisma.businessTable.findMany({
    where: { locationId, isActive: true },
    omit: TABLE_TOKEN_OMIT,
    orderBy: { label: 'asc' },
  });
};

// ── Delete Table ─────────────────────────────────────────────────────────────
const deleteTable = async (prisma, { businessProfileId, tableId }) => {
  const table = await prisma.businessTable.findUnique({
    where: { id: tableId },
    include: { location: { select: { businessProfileId: true } } },
  });
  if (!table || table.location.businessProfileId !== businessProfileId) throw new Error('Table not found.');
  return prisma.businessTable.update({ where: { id: tableId }, data: { isActive: false }, omit: TABLE_TOKEN_OMIT });
};

// ── Presence on the map ───────────────────────────────────────────────────────
// Branches with a beacon in use. Empty while Presence is switched off, and on
// any failure: a pin then simply has no Presence mark.
const branchesWithPresence = async (prisma, locationIds) => {
  if (!locationIds.length || !prisma.presenceBeacon) return new Set();
  if (!(await isPresenceEnabled(prisma))) return new Set();
  try {
    const beacons = await prisma.presenceBeacon.findMany({
      where: { locationId: { in: locationIds }, isActive: true, retiredAt: null },
      select: { locationId: true },
      distinct: ['locationId'],
    });
    return new Set(beacons.map((b) => b.locationId));
  } catch (err) {
    logger.warn({ err: err && err.message }, '[nearby] presence could not be read');
    return new Set();
  }
};

// ── Nearby Search ─────────────────────────────────────────────────────────────
// Bounding-box approximation: 1° lat ≈ 111km, 1° lng ≈ 111km × cos(lat).
// Returns locations within radiusKm, ordered by haversine distance asc.
// Each row also carries what a map pin shows: the business's cover photo and
// brand colour, `openState` (open | closed | unknown, now, in Ghana) and
// `hasPresence` (this branch has a working Azaman Presence beacon).
const searchNearby = async (prisma, { lat, lng, radiusKm = 10, category, q, verified, includeTesting, limit, page, now = new Date() }) => {
  const R = Math.min(parseFloat(radiusKm) || 10, 50);
  const latDelta = R / 111.0;
  const lngDelta = R / (111.0 * Math.cos((lat * Math.PI) / 180));
  const minLat = lat - latDelta; const maxLat = lat + latDelta;
  const minLng = lng - lngDelta; const maxLng = lng + lngDelta;
  const take = Math.min(parseInt(limit, 10) || 20, 50);
  const pageNum = Math.max(parseInt(page, 10) || 0, 0);

  const locationWhere = {
    isActive: true,
    // A range test never matches a null, so outlets without GPS are left out
    // of a nearby search without any extra condition.
    latitude:  { gte: minLat, lte: maxLat },
    longitude: { gte: minLng, lte: maxLng },
    businessProfile: {
      isSuspended: false,
      // The same shops the marketplace lists: not one its owner has paused
      // or taken out of public discovery.
      isPausedByOwner: false,
      isPubliclyDiscoverable: true,
      ...(category ? { category } : {}),
      // As in the marketplace search: `verified` alone means verified, and
      // includeTesting asks for Azaman's own testing businesses beside them.
      ...(verified && !includeTesting ? { isVerified: true, isTesting: false } : {}),
      ...(verified && includeTesting ? { AND: [{ OR: [{ isVerified: true }, { isTesting: true }] }] } : {}),
      ...(q ? { OR: [
        { businessName: { contains: q, mode: 'insensitive' } },
        { description: { contains: q, mode: 'insensitive' } },
      ]} : {}),
    },
  };

  // Phase 1 — fetch ALL locations in the bounding box (hard-capped at 500 to
  // prevent runaway queries). Cursor pagination on an unsorted result set is
  // meaningless, so we pull the full candidate pool here and sort by true
  // distance below.
  const today = accraToday(now);
  const locations = await prisma.businessLocation.findMany({
    where: locationWhere,
    take: 500,
    include: {
      businessProfile: {
        select: { id: true, bizId: true, businessName: true, category: true,
          logoUrl: true, coverPhotoUrl: true, brandAccentColor: true, storefrontDisabled: true,
          isVerified: true, isTesting: true, averageRating: true, totalEscrows: true },
      },
      hoursExceptions: {
        where: { date: { gte: new Date(today.getTime() - DAY_MS), lte: today } },
        select: { date: true, isClosed: true, openTime: true, closeTime: true },
      },
    },
  });

  // Phase 2 — compute actual haversine distance for every candidate, then sort
  // ascending so pagination operates on a globally-ordered list.
  const allSorted = locations.filter(loc => loc.latitude !== null && loc.longitude !== null).map(loc => {
    const dLat = (Number(loc.latitude) - lat) * (Math.PI/180);
    const dLng = (Number(loc.longitude) - lng) * (Math.PI/180);
    const a = Math.sin(dLat/2)**2 + Math.cos(lat*Math.PI/180)*Math.cos(Number(loc.latitude)*Math.PI/180)*Math.sin(dLng/2)**2;
    const dist = 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1-a));
    return { ...loc, distanceKm: Math.round(dist * 10) / 10 };
  });
  // Testing businesses come after every real one, however near.
  const after = (loc) => (isTesting(loc.businessProfile) ? 1 : 0);
  allSorted.sort((a, b) => after(a) - after(b) || a.distanceKm - b.distanceKm);

  // Offset-based pagination over the sorted pool.
  const pageItems = allSorted.slice(pageNum * take, (pageNum + 1) * take);
  const hasMore = allSorted.length > (pageNum + 1) * take;
  const presentAt = await branchesWithPresence(prisma, pageItems.map((loc) => loc.id));
  const boards = await boardsOf(prisma, pageItems, now);

  return {
    locations: pageItems.map(({ hoursExceptions, businessProfile, ...loc }) => {
      // A store page an admin switched off does not lend its look to the map.
      const { storefrontDisabled, ...shop } = withTestingTruth(businessProfile) || {};
      if (storefrontDisabled) Object.assign(shop, { coverPhotoUrl: null, brandAccentColor: null });
      return {
        ...loc,
        businessProfile: shop,
        openState: openStateAt({ operatingHours: loc.operatingHours, hoursExceptions }, now),
        hasPresence: presentAt.has(loc.id),
        ...(boards.has(loc.id) ? { fuel: boards.get(loc.id) } : {}),
      };
    }),
    hasMore,
    nextPage: hasMore ? pageNum + 1 : null,
  };
};

module.exports = { PUBLIC_HOURS_EXCEPTION_DAYS, createLocation, listMyLocations, getPublicLocations, updateLocation,
  deleteLocation, createTable, listTables, deleteTable, searchNearby, parseCoordinates };
