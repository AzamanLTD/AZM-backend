// services/marketplace/storyActionService.js
// =============================================================================
// What someone can do from a shop's story: order, buy, book a room, find a
// seat or get fuel.
//
// GET /api/stories/:id/action answers which business it is, what the story
// shows, and whether the job can be finished now:
//
//   state   READY       the button may open the item, or the business
//           PAUSED      the owner has stopped new orders and bookings
//           CLOSED      closed now (reopensAt "HH:mm" when it is known)
//           SOLD_OUT    the item it shows has run out, or the coach is full
//           ITEM_GONE   the item is no longer offered, or the trip has left
//           NOTHING     the business offers nothing to order or book now
//   item    { kind: 'PRODUCT' | 'ROOM' | 'TRIP', id, name, priceGhs, ... } when
//           the story is tied to one, otherwise null. priceGhs is the
//           merchant's own cedi price, never a conversion; null is unknown.
//   message 'PRODUCT' | 'TRIP' | 'THREAD' | null: how this person may write to
//           the business, by the same rules as POST /api/direct-messages/*.
//
// A story is tied to an item by one of our own links in its caption or in the
// target of the promotion it carries; the item must belong to the business the
// story names, so a link can never send people to somebody else's shop.
// =============================================================================
'use strict';

const { StoryError, storyIdOf } = require('../storyService');
const { PROFILE_SELECT, resolveExperience } = require('./merchantExperience');
const { onShelfWhere } = require('../shopShelvesService');
const { inStockWhere, shelfVisibleWhere, isSoldOut } = require('../productStockDisplay');
const priceService = require('../businessPriceService');
const { fareSummary, ghsOrNull } = require('../transitFares');
const { OPEN_STATUSES } = require('../transitSearchService');
const { findClosureRefusal, accraNow } = require('../storeClosureService');
const { openStateAt } = require('../openStateService');
const { SHARE_LINK_BASE } = require('../../src/config/shareLinks');

const DAY_MS = 24 * 60 * 60 * 1000;
const OUR_HOSTS = new Set([new URL(SHARE_LINK_BASE).hostname, 'www.azaman.tech', 'azaman.me', 'www.azaman.me']);
const ID = /^[A-Za-z0-9_-]{1,128}$/;

/** The item one of our links names: { kind, id, bizId } (a trip names no business), or null. */
function linkedItem(text) {
    for (const word of String(text || '').split(/\s+/).reverse()) {
        let url;
        try { url = new URL(word); } catch { continue; }
        if (url.protocol !== 'https:' || !OUR_HOSTS.has(url.hostname) || url.username || url.password || url.port) continue;
        const [area, name, ...rest] = url.pathname.split('/').filter(Boolean);
        if (!name || rest.length > 0) continue;
        if (area === 'ride' && ID.test(name)) return { kind: 'TRIP', id: name, bizId: null };
        if (area !== 'business') continue;
        const product = url.searchParams.getAll('product');
        const room = url.searchParams.getAll('room');
        if (product.length + room.length !== 1) continue;
        const id = product[0] || room[0];
        if (ID.test(id)) return { kind: product.length ? 'PRODUCT' : 'ROOM', id, bizId: name };
    }
    return null;
}

const cedis = (value) => {
    const amount = value === null || value === undefined ? null : ghsOrNull(value);
    return amount && amount.gt(0) ? amount.toFixed(2) : null;
};
const firstPicture = (urls) => (Array.isArray(urls) ? urls.find((u) => typeof u === 'string' && u.startsWith('https://')) : null) || null;
const GONE = { item: null, state: 'ITEM_GONE' };

async function productItem(prisma, businessProfileId, id) {
    const product = await prisma.businessProduct.findFirst({
        where: { id, businessProfileId, isActive: true, AND: [shelfVisibleWhere()] },
        select: { id: true, name: true, imageUrls: true, isAvailable: true, stockQty: true },
    });
    if (!product) return GONE;
    const row = (await priceService.resolveEffectiveGhsPrices(prisma, [id])).get(id);
    return {
        item: {
            kind: 'PRODUCT', id, name: product.name, imageUrl: firstPicture(product.imageUrls),
            priceGhs: row ? priceService.pesewasToGhsString(priceService.toPesewas(row.amountExact)) : null,
        },
        state: isSoldOut(product) ? 'SOLD_OUT' : 'READY',
        // The shop takes questions only about what is on its shelf.
        canAsk: product.isAvailable,
    };
}

// A room is sold for its dates, so nothing is said here about free nights.
async function roomItem(prisma, businessProfileId, id) {
    const room = await prisma.hotelRoom.findFirst({
        where: { id, businessProfileId, status: { not: 'MAINTENANCE' } },
        select: { id: true, roomType: true, imageUrls: true, basePriceGhs: true },
    });
    if (!room) return GONE;
    return {
        item: { kind: 'ROOM', id, name: room.roomType, imageUrl: firstPicture(room.imageUrls), priceGhs: cedis(room.basePriceGhs) },
        state: 'READY',
    };
}

async function tripItem(prisma, businessProfileId, id, now) {
    const trip = await prisma.transitTrip.findFirst({
        where: { id, businessProfileId, status: { in: OPEN_STATUSES }, departureAt: { gt: now } },
        include: { vehicle: { include: { seatMap: true } } },
    });
    if (!trip) return GONE;
    return {
        item: {
            kind: 'TRIP', id, name: `${trip.origin} to ${trip.destination}`, imageUrl: null,
            priceGhs: fareSummary(trip).fromGhs || null, departureAt: trip.departureAt,
        },
        state: Number(trip.availableSeats) > 0 ? 'READY' : 'SOLD_OUT',
        canAsk: true,
    };
}

/** Is there anything at all to order or book? */
async function offersAnything(prisma, businessProfileId, vertical, now) {
    const select = { id: true };
    if (vertical === 'HOSPITALITY') {
        return Boolean(await prisma.hotelRoom.findFirst({ where: { businessProfileId, status: { not: 'MAINTENANCE' } }, select }));
    }
    if (vertical === 'LOGISTICS') {
        return Boolean(await prisma.transitTrip.findFirst({
            where: { businessProfileId, status: { in: OPEN_STATUSES }, departureAt: { gt: now }, availableSeats: { gt: 0 } }, select,
        }));
    }
    if (vertical === 'FUEL') {
        return Boolean(await prisma.businessLocation.findFirst({ where: { businessProfileId, isActive: true }, select }));
    }
    if (vertical === 'FOOD_BEVERAGE' || vertical === 'RETAIL') {
        const shelf = onShelfWhere(businessProfileId);
        return Boolean(await prisma.businessProduct.findFirst({ where: { ...shelf, AND: [...shelf.AND, inStockWhere()] }, select }));
    }
    return true; // no order or booking is promised; its page is all there is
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

async function messageRoute(prisma, { business, vertical, item, canAsk, viewerId }) {
    if (canAsk && item.kind === 'PRODUCT' && vertical === 'RETAIL') return 'PRODUCT';
    if (canAsk && item.kind === 'TRIP') return 'TRIP';
    const thread = await prisma.businessConversation.findFirst({
        where: { businessProfileId: business.id, channel: 'CUSTOMER_SUPPORT', participantBId: viewerId, lastMessagePreview: { not: null } },
        select: { id: true },
    });
    return thread ? 'THREAD' : null;
}

async function storyAction(prisma, { storyId, viewerId, now = new Date() }) {
    const id = storyIdOf(storyId);
    const story = await prisma.story.findUnique({
        where: { id },
        select: {
            caption: true, expiresAt: true,
            businessProfile: {
                select: { ...PROFILE_SELECT, id: true, userId: true, bizId: true, businessName: true, logoUrl: true, isSuspended: true },
            },
        },
    });
    const business = story?.businessProfile;
    if (!story || new Date(story.expiresAt) <= now || business?.isSuspended) {
        throw new StoryError(410, 'STORY_GONE', 'This story is no longer available.');
    }
    if (!business) throw new StoryError(409, 'NOT_A_BUSINESS_STORY', 'This story is not from a business.');

    const { vertical } = resolveExperience(business);
    const promotion = await prisma.businessAdPost.findFirst({ where: { storyId: id }, select: { ctaTarget: true } });
    const link = linkedItem(promotion?.ctaTarget) || linkedItem(story.caption);
    const ours = link && (link.bizId === null || link.bizId === business.bizId);
    const read = { PRODUCT: productItem, ROOM: roomItem, TRIP: tripItem };
    const { item, state: itemState, canAsk = false } = ours
        ? await read[link.kind](prisma, business.id, link.id, now)
        : { item: null, state: 'READY' };

    let state = itemState;
    let reopensAt = null;
    if (business.isPausedByOwner) state = 'PAUSED';
    else if (state === 'READY') {
        const closed = await closure(prisma, business.id, vertical, now);
        if (closed) {
            state = 'CLOSED';
            reopensAt = closed.reopensAt;
        } else if (!item && !(await offersAnything(prisma, business.id, vertical, now))) state = 'NOTHING';
    }

    const isOwner = business.userId === viewerId;
    const following = !isOwner && Boolean(await prisma.businessFollower.findFirst({
        where: { businessProfileId: business.id, customerId: viewerId }, select: { id: true },
    }));
    return {
        business: { id: business.id, bizId: business.bizId, name: business.businessName, logoUrl: business.logoUrl, vertical },
        state, reopensAt, item,
        isOwner, following,
        message: isOwner ? null : await messageRoute(prisma, { business, vertical, item, canAsk, viewerId }),
    };
}

module.exports = { linkedItem, storyAction };
