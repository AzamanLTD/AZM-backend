// services/marketplace/storyItems.js
// =============================================================================
// The products, rooms and trips shown on a shop's story, as they are now.
//
// A story keeps only ids (StoryOffer). Every read of a story asks here for the
// present name, picture and cedi price, and whether the item can be bought now,
// so a story never sells at an old price or sells something that has run out.
//
//   state   READY      it can be bought or booked now
//           PAUSED     the owner has stopped new orders and bookings
//           CLOSED     the business is closed now
//           SOLD_OUT   it has run out, or the coach is full
//           NO_PRICE   the shop has not given a cedi price, so nobody can pay
//
// Beside the state: `pictures` (up to eight, in the shop's order), `stockLeft`
// (the exact count only when five or fewer are left, as on the shelf) and
// `wasGhs` (a price it really had before a recent reduction, by the rule in
// businessPriceService.resolveEarlierGhsPrices; null otherwise), and `about`: one
// short line on what it is, from the shop's own description, or null. A trip has
// `departureAt` instead.
//
// An item somebody else is paying for is not known here yet. When holds exist,
// readers.PRODUCT is the one place to answer it: state 'HELD' with `heldUntil`.
//
// An item that is no longer offered (removed, hidden, a room out of use, a trip
// that has left) is not returned at all: it drops out of the story. So does one
// that does not belong to the business the story names.
//
// Everything is read in batches: one feed of many stories is a fixed number of
// queries, plus the opening hours of each business that shows items.
// =============================================================================
'use strict';

const logger = require('../../src/config/logger');
const { StoryError } = require('../storyError');
const { PROFILE_SELECT, resolveExperience } = require('./merchantExperience');
const { shelfVisibleWhere, isSoldOut, stockState } = require('../productStockDisplay');
const priceService = require('../businessPriceService');
const { fareSummary, ghsOrNull } = require('../transitFares');
const { OPEN_STATUSES } = require('../transitSearchService');
const { findClosureRefusal, accraNow } = require('../storeClosureService');
const { DAY_STAY_SETTINGS, dayStayOf } = require('../hotelDayStay');
const { openStateAt } = require('../openStateService');

const MAX_ITEMS = 5;
const MAX_PICTURES = 8;
const ABOUT_LENGTH = 90;
const DAY_MS = 24 * 60 * 60 * 1000;
const ID = /^[A-Za-z0-9_-]{1,128}$/;
const COLUMN = Object.freeze({ PRODUCT: 'productId', ROOM: 'roomId', TRIP: 'tripId' });

const keyOf = ({ kind, id }) => `${kind}:${id}`;
const pictures = (urls) => (Array.isArray(urls) ? urls.filter((u) => typeof u === 'string' && u.startsWith('https://')) : []);

/** The first line of a description, cut at a word when it is long. */
const oneLine = (text) => {
    const line = String(text || '').split(/[\r\n]+/).map((part) => part.replace(/\s+/g, ' ').trim()).find(Boolean);
    if (!line || line.length <= ABOUT_LENGTH) return line || null;
    const cut = line.slice(0, ABOUT_LENGTH - 1).replace(/[\uD800-\uDBFF]$/, '');
    const space = cut.lastIndexOf(' ');
    return `${(space > ABOUT_LENGTH / 2 ? cut.slice(0, space) : cut).trimEnd()}…`;
};
const cedis = (value) => {
    const amount = value === null || value === undefined ? null : ghsOrNull(value);
    return amount && amount.gt(0) ? amount.toFixed(2) : null;
};

// The earlier price is an extra: without it the item is still sold.
async function earlierPrices(prisma, prices, now) {
    try {
        return await priceService.resolveEarlierGhsPrices(prisma, prices, now);
    } catch (err) {
        logger.warn({ err }, '[storyItems] earlier prices could not be read; none are shown');
        return new Map();
    }
}

/** Only for a room its hotel sells by the day: what a day costs, and from when until when. */
const forTheDay = (room) => {
    const hours = dayStayOf(room.businessProfile);
    const price = hours && cedis(room.dayPriceGhs);
    return price ? { dayPriceGhs: price, dayStay: hours } : {};
};

// Each reader answers { businessProfileId, state, canAsk, pictures, item } for
// the ids that are offered now, and nothing for the others.
const readers = {
    async PRODUCT(prisma, ids, now) {
        const rows = await prisma.businessProduct.findMany({
            where: { id: { in: ids }, isActive: true, AND: [shelfVisibleWhere()] },
            select: { id: true, businessProfileId: true, name: true, imageUrls: true, isAvailable: true, stockQty: true, description: true },
        });
        const prices = await priceService.resolveEffectiveGhsPrices(prisma, rows.map((r) => r.id));
        const earlier = await earlierPrices(prisma, prices, now);
        return rows.map((row) => {
            const price = prices.get(row.id);
            const priceGhs = price ? priceService.pesewasToGhsString(priceService.toPesewas(price.amountExact)) : null;
            return {
                businessProfileId: row.businessProfileId,
                // The shop takes questions only about what is on its shelf.
                canAsk: row.isAvailable,
                state: isSoldOut(row) ? 'SOLD_OUT' : priceGhs === null ? 'NO_PRICE' : 'READY',
                pictures: pictures(row.imageUrls),
                item: {
                    kind: 'PRODUCT', id: row.id, name: row.name, about: oneLine(row.description), priceGhs, wasGhs: earlier.get(row.id) || null,
                    stockLeft: stockState(row) === 'LOW' ? Number(row.stockQty) : null,
                },
            };
        });
    },
    // A room is sold for its dates, so nothing is said here about free nights.
    async ROOM(prisma, ids) {
        const rows = await prisma.hotelRoom.findMany({
            where: { id: { in: ids }, status: { not: 'MAINTENANCE' } },
            select: {
                id: true, businessProfileId: true, roomType: true, imageUrls: true, basePriceGhs: true, capacity: true, dayPriceGhs: true,
                businessProfile: { select: DAY_STAY_SETTINGS },
            },
        });
        return rows.map((row) => ({
            businessProfileId: row.businessProfileId,
            canAsk: false,
            state: 'READY',
            pictures: pictures(row.imageUrls),
            item: {
                kind: 'ROOM', id: row.id, name: row.roomType, priceGhs: cedis(row.basePriceGhs),
                ...forTheDay(row),
                about: row.capacity > 0 ? `For ${row.capacity} ${row.capacity === 1 ? 'guest' : 'guests'}` : null,
            },
        }));
    },
    async TRIP(prisma, ids, now) {
        const rows = await prisma.transitTrip.findMany({
            where: { id: { in: ids }, status: { in: OPEN_STATUSES }, departureAt: { gt: now } },
            include: { vehicle: { include: { seatMap: true } } },
        });
        return rows.map((row) => ({
            businessProfileId: row.businessProfileId,
            canAsk: true,
            state: Number(row.availableSeats) > 0 ? 'READY' : 'SOLD_OUT',
            pictures: pictures([row.vehicle?.imageUrl]),
            item: {
                kind: 'TRIP', id: row.id, name: `${row.origin} to ${row.destination}`,
                priceGhs: fareSummary(row).fromGhs || null, departureAt: row.departureAt,
            },
        }));
    },
};

/** Items offered now, by "KIND:id". `refs` is [{ kind, id }]. */
async function readItems(prisma, refs, now) {
    const found = new Map();
    await Promise.all(Object.entries(readers).map(async ([kind, read]) => {
        const ids = [...new Set(refs.filter((r) => r.kind === kind).map((r) => r.id))];
        if (ids.length === 0) return;
        for (const entry of await read(prisma, ids, now)) found.set(keyOf(entry.item), entry);
    }));
    return found;
}

/**
 * Closed now? A holiday closes a kitchen and a shop, as checkout does. The
 * weekly hours close only what is fetched or eaten there: a kitchen or a fuel
 * station. A shop takes orders overnight, and rooms and seats are booked for
 * another time. Hours nobody entered never close anything.
 */
async function closure(prisma, businessProfileId, vertical, now) {
    if (vertical === 'FOOD_BEVERAGE' || vertical === 'RETAIL') {
        const refusal = await findClosureRefusal(prisma, { businessProfileId, now });
        if (refusal) return { reopensAt: refusal.reopensAt };
    }
    if (vertical !== 'FOOD_BEVERAGE' && vertical !== 'FUEL') return null;
    const today = new Date(`${accraNow(now).date}T00:00:00.000Z`);
    const branches = await prisma.businessLocation.findMany({
        where: { businessProfileId, isActive: true },
        select: {
            operatingHours: true,
            hoursExceptions: {
                where: { date: { gte: new Date(today.getTime() - DAY_MS), lte: today } },
                select: { date: true, isClosed: true, openTime: true, closeTime: true },
            },
        },
    });
    const allClosed = branches.length > 0 && branches.every((b) => openStateAt(b, now) === 'closed');
    return allClosed ? { reopensAt: null } : null;
}

/** Can this business take an order or a booking now? { state, reopensAt } */
async function businessNow(prisma, business, now) {
    if (business.isPausedByOwner) return { state: 'PAUSED', reopensAt: null };
    const closed = await closure(prisma, business.id, resolveExperience(business).vertical, now);
    return closed ? { state: 'CLOSED', reopensAt: closed.reopensAt } : { state: 'READY', reopensAt: null };
}

const SHOP_SELECT = Object.freeze({ id: true, bizId: true, businessName: true, logoUrl: true, brandAccentColor: true });

/** The shop as a story shows it. accentColor is its own brand colour, or null. */
const shopView = (business) => ({
    id: business.id, bizId: business.bizId, name: business.businessName, logoUrl: business.logoUrl,
    accentColor: business.brandAccentColor || null, vertical: resolveExperience(business).vertical,
});

/** One item as it is sent out, with the state of the business over it. */
const shown = (entry, open) => ({
    ...entry.item,
    imageUrl: entry.pictures[0] || null,
    pictures: entry.pictures.slice(0, MAX_PICTURES),
    state: open.state === 'PAUSED' || entry.state === 'READY' ? open.state : entry.state,
});

const refOf = (row) => {
    const kind = Object.keys(COLUMN).find((k) => row[COLUMN[k]]);
    return { kind, id: row[COLUMN[kind]] };
};

/** The ids each story carries, in the shop's order: Map storyId → [{ kind, id }]. */
async function offerRefs(prisma, storyIds) {
    const rows = storyIds.length === 0 ? [] : await prisma.storyOffer.findMany({
        where: { storyId: { in: storyIds } },
        orderBy: [{ storyId: 'asc' }, { position: 'asc' }],
        select: { storyId: true, productId: true, roomId: true, tripId: true },
    });
    const refs = new Map();
    for (const row of rows) refs.set(row.storyId, [...(refs.get(row.storyId) || []), refOf(row)]);
    return refs;
}

/**
 * What each story sells now, as Map storyId → { shop, items }. `stories` is
 * [{ id, businessProfileId }]. A failed read never keeps the stories from
 * loading: it answers null, which means unknown, not "nothing for sale".
 */
async function offersForStories(prisma, stories, now = new Date()) {
    const posted = stories.filter((s) => s.businessProfileId);
    try {
        const refs = await offerRefs(prisma, posted.map((s) => s.id));
        if (refs.size === 0) return new Map();
        const selling = posted.filter((s) => refs.has(s.id));
        const [found, businesses] = await Promise.all([
            readItems(prisma, [...refs.values()].flat(), now),
            prisma.businessProfile.findMany({
                where: { id: { in: [...new Set(selling.map((s) => s.businessProfileId))] }, isSuspended: false },
                select: { ...PROFILE_SELECT, ...SHOP_SELECT },
            }),
        ]);
        const open = new Map(await Promise.all(businesses.map(async (b) => [b.id, await businessNow(prisma, b, now)])));
        const shops = new Map(businesses.map((b) => [b.id, shopView(b)]));
        return new Map(selling.map((story) => [story.id, {
            shop: shops.get(story.businessProfileId) || null,
            items: !open.has(story.businessProfileId) ? [] : refs.get(story.id)
                .map((ref) => found.get(keyOf(ref)))
                .filter((entry) => entry && entry.businessProfileId === story.businessProfileId)
                .map((entry) => shown(entry, open.get(story.businessProfileId))),
        }]));
    } catch (err) {
        logger.error({ err }, '[storyItems] what these stories sell could not be read');
        return null;
    }
}

/**
 * The fields a story is sent with: `offers` (the items, none, or null when
 * unknown) and `shop`, who sells them, only on a story that sells.
 */
const offerFields = (selling, storyId) => ({
    offers: selling ? selling.get(storyId)?.items || [] : null,
    shop: selling?.get(storyId)?.shop || null,
});

async function withOffers(prisma, stories, now = new Date()) {
    const selling = await offersForStories(prisma, stories, now);
    return stories.map((s) => ({ ...s, ...offerFields(selling, s.id) }));
}

/**
 * Reads the items a shop wants on a story, from the request: a list, or the
 * same list as JSON text in a form. Null when none were sent.
 */
function parseOffers(raw) {
    if (raw === undefined || raw === null || raw === '') return null;
    let list = raw;
    if (typeof raw === 'string') {
        try { list = JSON.parse(raw); } catch { list = null; }
    }
    const usable = Array.isArray(list) && list.length >= 1 && list.length <= MAX_ITEMS && list.every((r) => (
        r && Object.hasOwn(COLUMN, r.kind) && typeof r.id === 'string' && ID.test(r.id)
    ));
    if (!usable) throw new StoryError(400, 'INVALID_OFFERS', `Choose one to ${MAX_ITEMS} things to sell from this story.`);
    const refs = list.map(({ kind, id }) => ({ kind, id }));
    if (new Set(refs.map(keyOf)).size !== refs.length) {
        throw new StoryError(400, 'INVALID_OFFERS', 'The same item is chosen twice.');
    }
    return refs;
}

/**
 * Checks that every item is offered by exactly this business now, and answers
 * the picture to use when the shop took none: `picture` when it is one of the
 * chosen items' own pictures, otherwise the first one they have.
 */
async function checkOffers(prisma, businessProfileId, refs, { picture, now = new Date() } = {}) {
    const found = await readItems(prisma, refs, now);
    const entries = refs.map((ref) => found.get(keyOf(ref)));
    if (entries.some((entry) => !entry || entry.businessProfileId !== businessProfileId)) {
        throw new StoryError(409, 'OFFER_NOT_AVAILABLE', 'Something you chose is no longer offered by this business. Choose again.');
    }
    const own = entries.flatMap((entry) => entry.pictures);
    if (picture && !own.includes(picture)) {
        throw new StoryError(400, 'INVALID_PICTURE', 'Choose one of the pictures of what you are selling.');
    }
    return { picture: picture || own[0] || null };
}

/** The rows for a story's items, in order. */
const offerRows = (refs) => refs.map((ref, position) => ({ position, [COLUMN[ref.kind]]: ref.id }));

module.exports = {
    SHOP_SELECT, shopView, offerFields,
    MAX_ITEMS, keyOf, readItems, businessNow, shown, offerRefs, offersForStories, withOffers, parseOffers, checkOffers, offerRows,
};
