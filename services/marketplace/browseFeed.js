// services/marketplace/browseFeed.js
// =============================================================================
// The picture feed inside Shop and Eat, the carousel above it, and what a
// person saved.
//
// A FEED IS
//   1. a ranked list made for the person when they open it (ranking/rankedList),
//   2. then everything else in the view, in the general order (browseOrder).
// Either works without the other: with no figures yet, or for a search, a feed
// is the general order from the start.
//
// EVERY PAGE
//   looks at what is next, leaves out what cannot be shown at this moment (sold
//   out, no price, not served now, shop closed, hidden by this person), and
//   deals it out with no more than two in a row from one shop (dealOut).
//
// THE CURSOR carries where the person is: which list, how far in it, how far in
// the general order, the things still waiting and the shop shown last. The list
// and the order never change under it, so nothing is repeated or skipped.
//
// GET /items (discoveryService.searchDiscoveryItems) stays as it is for
// installed apps.
// =============================================================================
'use strict';

const crypto = require('crypto');
const { Prisma } = require('@prisma/client');
const discovery = require('./discoveryService');
const { expandSubcategories, textOf, one, categoryOf, limitOf } = require('./browseSubcategories');
const order = require('./browseOrder');
const { cardsFor, ID_RE } = require('./browseCards');
const lists = require('./ranking/rankedList');
const banners = require('./browseBanners');

const { DiscoveryParamError } = discovery;
const { dealOut, MAX_WAITING, MAX_IN_A_ROW } = order;

const FEED_CATEGORIES = Object.freeze(['RETAIL', 'FOOD_BEVERAGE']);
const LOOKAHEAD = 24;               // extra rows read, to find another shop
const MAX_LOOKS = 4;
const CURSOR_MAX_LEN = 4096;
const MAX_SUBCATEGORIES = 10;
const CAROUSEL_DEFAULT = 5;
const CAROUSEL_MAX = 10;
const CAROUSEL_LEAST = 3;            // one in the middle, one leaning on each side
const START = Object.freeze({ n: 0, ...order.START, waiting: [], run: ['', 0] });

// ─── what may be asked ───────────────────────────────────────────────────────

/** Shop and Eat have a feed. Stay, Ride and Fuel are found in other ways. */
function feedCategory(raw) {
    const category = categoryOf(raw);
    if (!FEED_CATEGORIES.includes(category)) {
        throw new DiscoveryParamError('category', `category must be one of: ${FEED_CATEGORIES.join(', ')}`);
    }
    return category;
}

function parseFeedParams(query = {}) {
    const wanted = query.subcategory === undefined ? [] : [].concat(query.subcategory);
    const subcategories = [...new Set(wanted.map((s) => String(s).trim()).filter(Boolean))].sort();
    if (subcategories.length > MAX_SUBCATEGORIES) {
        throw new DiscoveryParamError('subcategory', `at most ${MAX_SUBCATEGORIES} subcategories at once`);
    }
    const params = {
        category: feedCategory(query.category),
        subcategories,
        q: textOf(query.q, 100, 'q'),
        nearCity: textOf(query.nearCity, 100, 'nearCity'),
        includeSoldOut: one(query.includeSoldOut) === 'true',
        limit: limitOf(query.limit),
        cursor: null,
    };
    if (query.cursor) {
        params.cursor = decodeCursor(one(query.cursor), viewKey(params));
        if (!params.cursor) throw badCursor();
    }
    return params;
}
const badCursor = () => new DiscoveryParamError('cursor', 'this place in the feed is no longer kept: start again from the top');

// A cursor belongs to one view. Used with another it would skip things
// silently, so it is refused and the app starts that view from the top. The
// view is also what a ranked list is made for, so sold-out things are not in it.
const viewKey = (p) => crypto.createHash('sha256')
    .update(JSON.stringify([p.category, p.subcategories, p.q, (p.nearCity || '').toLowerCase()]))
    .digest('base64url').slice(0, 16);

const encodeCursor = (c) => Buffer.from(JSON.stringify({
    v: 3, k: c.view, l: c.list, n: c.n, s: c.seed, t: c.asOf, f: c.far, p: c.place, i: c.id,
    w: c.waiting.map((w) => [w.id, w.shopId, w.far, w.reason || 0]), r: c.run,
})).toString('base64url');

// Everything in a cursor is a stranger's input until it has passed here.
function decodeCursor(raw, view) {
    if (typeof raw !== 'string' || raw.length > CURSOR_MAX_LEN) return null;
    let c;
    try { c = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')); } catch { return null; }
    if (!c || typeof c !== 'object' || c.v !== 3 || c.k !== view) return null;
    const now = Date.now();
    const id = (value) => typeof value === 'string' && ID_RE.test(value);
    const idOrNone = (value) => value === '' || id(value);
    if (!idOrNone(c.l) || !Number.isSafeInteger(c.n) || c.n < 0) return null;
    if (!Number.isSafeInteger(c.s) || c.s < 0) return null;
    if (!Number.isSafeInteger(c.t) || c.t > now + 60_000 || c.t < now - lists.KEEP_MS) return null;
    if (![0, 1, 2].includes(c.f)) return null;
    if (typeof c.p !== 'number' || !Number.isFinite(c.p) || c.p < -1) return null;
    if (!idOrNone(c.i)) return null;
    if (!Array.isArray(c.w) || c.w.length > MAX_WAITING || !c.w.every((w) => Array.isArray(w) && w.length === 4 && id(w[0]) && id(w[1])
        && [0, 1, 2].includes(w[2]) && (w[3] === 0 || /^[A-Z_]{1,30}$/.test(w[3])))) return null;
    if (!Array.isArray(c.r) || c.r.length !== 2 || !idOrNone(c.r[0])
        || !Number.isInteger(c.r[1]) || c.r[1] < 0 || c.r[1] > MAX_IN_A_ROW) return null;
    return {
        view, list: c.l, n: c.n, seed: c.s, asOf: c.t, far: c.f, place: c.p, id: c.i,
        waiting: c.w.map(([itemId, shopId, far, reason]) => ({ id: itemId, shopId, far, reason: reason || null })), run: c.r,
    };
}

async function assertCategoryStored(prisma, category) {
    const available = require('../businessCategoryAvailability');
    if (!(await available.isCategoryAvailable(prisma, category))) {
        throw new DiscoveryParamError('category', `category not available yet: ${category}`);
    }
}

// ─── the feed ────────────────────────────────────────────────────────────────

// What comes next after a place: the ranked list, then the general order
// without what was in the list. Every row says the place after it (`at`).
async function rowsAfter(prisma, { list, inList, view }, after, take) {
    const { far, place, id } = after;
    const ranked = list.rows.slice(after.n, after.n + take)
        .map((row, i) => ({ ...row, at: { n: after.n + i + 1, far, place, id } }));
    if (ranked.length === take) return { rows: ranked, after: ranked[take - 1].at, end: false };
    const n = list.rows.length;
    const rest = await order.nextInOrder(prisma, view, after, take);
    const last = rest[rest.length - 1];
    return {
        rows: ranked.concat(rest.filter((r) => !inList.has(r.id)).map((r) => (
            { id: r.id, shopId: r.shopId, far: r.far, at: { n, far: r.far, place: r.place, id: r.id } }))),
        after: last ? { n, far: last.far, place: last.place, id: last.id } : { n, far, place, id },
        end: rest.length < take,
    };
}

// One look is enough unless most of what is next cannot be shown just now
// (sold out, not served at this hour). Then it looks further, four times as far
// each time, and after MAX_LOOKS answers a short page with a cursor.
async function nextPage(prisma, source, { limit, start, check }) {
    const wanted = limit + LOOKAHEAD;
    const found = [];
    let after = start;
    let take = Math.max(wanted * 2, 100);
    let end = false;
    for (let look = 0; look < MAX_LOOKS && !end && found.length < wanted; look += 1) {
        const next = await rowsAfter(prisma, source, after, take);
        const waiting = look === 0 ? start.waiting.map((w) => ({ ...w, waited: true })) : [];
        const rows = waiting.concat(next.rows);
        const ok = await order.showable(prisma, rows.map((r) => r.id), check);
        found.push(...rows.filter((r) => ok.has(r.id)));
        ({ after, end } = next);
        take *= 4;
    }
    const page = dealOut(found, { limit, run: start.run, exhausted: end });
    // If things are left over, the next page starts after the last one dealt or
    // set aside; if none are, after the last one looked at.
    return { page, after: page.unread ? page.last?.at || start : after };
}

async function browseFeed(prisma, query, { viewerId = null, now = new Date() } = {}) {
    const params = parseFeedParams(query);
    const { category, nearCity, q, limit, includeSoldOut } = params;
    await assertCategoryStored(prisma, category);
    const within = await expandSubcategories(prisma, params.subcategories);
    const view = viewKey(params);
    let start = params.cursor;
    let list;
    if (start) {
        list = await lists.readList(prisma, start.list, { view, viewerId, now });
        if (!list) throw badCursor();
    } else {
        list = q ? { id: '', rows: [] } : await lists.startList(prisma, { view, category, within, nearCity, viewerId, now });
        start = { ...START, ...order.startOf(now), view, list: list.id };
    }
    const source = {
        list, inList: new Set(list.rows.map((r) => r.id)), view: { category, within, q, nearCity, seed: start.seed, asOf: start.asOf },
    };
    const { page, after } = await nextPage(prisma, source, { limit, start, check: { viewerId, includeSoldOut, now } });
    return {
        items: await cardsFor(prisma, page.out, { viewerId, now, nearCity }),
        nextCursor: page.more ? encodeCursor({ ...start, ...after, waiting: page.waiting, run: page.run }) : null,
    };
}

// ─── the carousel ────────────────────────────────────────────────────────────

// The best few things of shops an Azaman admin features (featuredBusiness.js).
const featuredSql = ({ category, now }) => Prisma.sql`
    SELECT x.id, b."id" AS "shopId" FROM "BusinessProfile" b, LATERAL (
        SELECT f."productId" AS id, f."popularity" FROM "ItemFigures" f
         WHERE f."businessProfileId" = b."id" AND f."category" = ${category} AND f."hasPicture" ORDER BY f."popularity" DESC LIMIT 4) x
     WHERE b."isFeatured" AND (b."featuredUntil" IS NULL OR b."featuredUntil" > ${now}) ORDER BY x."popularity" DESC LIMIT 40`;

/**
 * A few things with a picture that can be ordered now, each from another shop:
 * what most people bought lately, then featured shops, then the ranking. While
 * fewer than three shops have one, their other things fill it up to three.
 */
async function carousel(prisma, query = {}, { viewerId = null, now = new Date() } = {}) {
    const category = feedCategory(query.category);
    const nearCity = textOf(query.nearCity, 100, 'nearCity');
    const limit = limitOf(query.limit, CAROUSEL_DEFAULT, CAROUSEL_MAX);
    await assertCategoryStored(prisma, category);
    const view = viewKey({ category, subcategories: [], q: null, nearCity });
    const [featured, list, bought] = await Promise.all([
        prisma.$queryRaw(featuredSql({ category, now })),
        lists.sharedList(prisma, { view, category, within: null, nearCity, now }),
        banners.boughtMost(prisma, category, now),
    ]);
    const rest = list.rows.length ? list.rows.filter((r) => r.parts.picture === 1).slice(0, 120)
        : await order.nextInOrder(prisma, { category, within: null, q: null, nearCity, ...order.startOf(now) }, order.START, 120);
    const ranked = new Map(list.rows.map((r) => [r.id, r]));
    const first = new Map(); // a thing keeps its first place, and the reason it has there
    for (const r of [...bought, ...featured.map((f) => ranked.get(f.id) || f), ...rest]) if (!first.has(r.id)) first.set(r.id, r);
    const candidates = [...first.values()];
    const ok = await order.showable(prisma, candidates.map((r) => r.id), { viewerId, now });
    const shops = new Set();
    // A few more than asked: a hold or a damaged price can still take one out.
    const picked = candidates.filter((r) => ok.has(r.id) && !shops.has(r.shopId) && shops.add(r.shopId)).slice(0, limit * 3);
    const read = async (rows) => (await cardsFor(prisma, rows, { viewerId, now, nearCity })).filter((c) => c.state.canBuy && c.pictures.length > 0);
    const items = (await read(picked)).slice(0, limit);
    const least = Math.min(limit, CAROUSEL_LEAST);
    if (items.length < least) {
        const more = candidates.filter((r) => ok.has(r.id) && !picked.includes(r)).slice(0, limit * 3);
        items.push(...(await read(more)).slice(0, least - items.length));
    }
    return { items };
}

/** The banners between the pictures (browseBanners.js). */
async function feedBanners(prisma, query = {}, { viewerId = null, now = new Date() } = {}) {
    const category = feedCategory(query.category);
    await assertCategoryStored(prisma, category);
    return banners.bannersFor(prisma, category, { viewerId, now });
}

// ─── saved ───────────────────────────────────────────────────────────────────

/** What this person saved, last saved first, also what cannot be bought now. */
async function savedItems(prisma, userId, query = {}, { now = new Date() } = {}) {
    const limit = limitOf(query.limit);
    const raw = one(query.cursor);
    let after = null;
    if (raw) {
        const [, at, id] = /^(\d{10,16})\.([A-Za-z0-9_-]{1,64})$/.exec(String(raw)) || [];
        if (!at || Number(at) > 8.64e15) throw badCursor();
        after = { at: new Date(Number(at)), id };
    }
    const rows = await prisma.itemInterest.findMany({
        where: {
            userId, savedAt: { not: null },
            ...(after ? { OR: [{ savedAt: { lt: after.at } }, { savedAt: after.at, productId: { gt: after.id } }] } : {}),
        },
        orderBy: [{ savedAt: 'desc' }, { productId: 'asc' }], take: limit + 1, select: { productId: true, savedAt: true },
    });
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    return {
        items: await cardsFor(prisma, page.map((r) => ({ id: r.productId })), { viewerId: userId, now }),
        nextCursor: rows.length > limit ? `${last.savedAt.getTime()}.${last.productId}` : null,
    };
}

module.exports = {
    browseFeed, carousel, feedBanners, savedItems, FEED_CATEGORIES,
    forget: () => { order.forget(); lists.forget(); banners.forget(); },
    _internal: { parseFeedParams, decodeCursor, encodeCursor, viewKey, START },
};
