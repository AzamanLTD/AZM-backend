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
//           NO_PRICE    the shop has not given it a cedi price
//   items   up to five { kind: 'PRODUCT' | 'ROOM' | 'TRIP', id, name, imageUrl,
//           priceGhs, state }, each with its own state. priceGhs is the
//           merchant's own cedi price, never a conversion; null is unknown.
//   item    the first of them, or null
//   message 'PRODUCT' | 'TRIP' | 'THREAD' | null: how this person may write to
//           the business, by the same rules as POST /api/direct-messages/*.
//
// The items are the ones the shop put on the story (StoryOffer). A story posted
// without any may still name one by one of our own links, in the target of the
// promotion it carries or in its caption. Either way an item must belong to the
// business the story names, so nobody is sent to somebody else's shop.
// =============================================================================
'use strict';

const { StoryError, storyIdOf } = require('../storyError');
const { PROFILE_SELECT, resolveExperience } = require('./merchantExperience');
const { onShelfWhere } = require('../shopShelvesService');
const { inStockWhere } = require('../productStockDisplay');
const { OPEN_STATUSES } = require('../transitSearchService');
const { SHARE_LINK_BASE } = require('../../src/config/shareLinks');
const { SHOP_SELECT, shopView, keyOf, readItems, businessNow, shown, offerRefs } = require('./storyItems');
const { savedAmong } = require('./savedProductService');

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

// About the first item, when there is one to ask about.
async function messageRoute(prisma, { business, vertical, entry, viewerId }) {
    if (entry?.canAsk && entry.item.kind === 'PRODUCT' && vertical === 'RETAIL') return 'PRODUCT';
    if (entry?.canAsk && entry.item.kind === 'TRIP') return 'TRIP';
    const thread = await prisma.businessConversation.findFirst({
        where: { businessProfileId: business.id, channel: 'CUSTOMER_SUPPORT', participantBId: viewerId, lastMessagePreview: { not: null } },
        select: { id: true },
    });
    return thread ? 'THREAD' : null;
}

/** The one item a story without items of its own links to, as a list. */
async function linkedRefs(prisma, storyId, caption, business) {
    const promotion = await prisma.businessAdPost.findFirst({ where: { storyId }, select: { ctaTarget: true } });
    const link = linkedItem(promotion?.ctaTarget) || linkedItem(caption);
    return link && (link.bizId === null || link.bizId === business.bizId) ? [{ kind: link.kind, id: link.id }] : [];
}

async function storyAction(prisma, { storyId, viewerId, now = new Date() }) {
    const id = storyIdOf(storyId);
    const story = await prisma.story.findUnique({
        where: { id },
        select: {
            caption: true, expiresAt: true, hiddenAt: true,
            businessProfile: {
                select: { ...PROFILE_SELECT, ...SHOP_SELECT, userId: true, isSuspended: true },
            },
        },
    });
    const business = story?.businessProfile;
    if (!story || story.hiddenAt || new Date(story.expiresAt) <= now || business?.isSuspended) {
        throw new StoryError(410, 'STORY_GONE', 'This story is no longer available.');
    }
    if (!business) throw new StoryError(409, 'NOT_A_BUSINESS_STORY', 'This story is not from a business.');

    const { vertical } = resolveExperience(business);
    const open = await businessNow(prisma, business, now);
    const refs = (await offerRefs(prisma, [id])).get(id) || await linkedRefs(prisma, id, story.caption, business);
    const found = await readItems(prisma, refs, now);
    const entries = refs.map((ref) => found.get(keyOf(ref))).filter((e) => e && e.businessProfileId === business.id);
    // Whether this person saved each product; null when it could not be read.
    const saved = await savedAmong(prisma, viewerId, entries.filter((e) => e.item.kind === 'PRODUCT').map((e) => e.item.id));
    const items = entries.map((entry) => ({
        ...shown(entry, open),
        ...(entry.item.kind === 'PRODUCT' ? { saved: saved ? saved.has(entry.item.id) : null } : {}),
    }));

    let state = open.state;
    if (state !== 'PAUSED' && items.length > 0) {
        state = items.some((item) => item.state === 'READY') ? 'READY' : items[0].state;
    } else if (state !== 'PAUSED' && refs.length > 0) state = 'ITEM_GONE';
    else if (state === 'READY' && !(await offersAnything(prisma, business.id, vertical, now))) state = 'NOTHING';

    const isOwner = business.userId === viewerId;
    const following = !isOwner && Boolean(await prisma.businessFollower.findFirst({
        where: { businessProfileId: business.id, customerId: viewerId }, select: { id: true },
    }));
    return {
        business: shopView(business),
        state, reopensAt: state === 'CLOSED' ? open.reopensAt : null,
        items, item: items[0] || null,
        isOwner, following,
        message: isOwner ? null : await messageRoute(prisma, { business, vertical, entry: entries[0], viewerId }),
    };
}

module.exports = { linkedItem, storyAction };
