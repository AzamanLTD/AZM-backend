// services/marketplace/browseBanners.js
// =============================================================================
// The banners between the pictures of the feed, of two sorts that take turns.
//
// SEVERAL SHOPS: a few things that belong together for one plain reason, so
// that one row says what would otherwise take many.
//
//   BOUGHT_MOST   what the most different people bought in the last 30 days
//   LOW_PRICE     good things at or under one price (`upTo`)
//   NEW           put up in the last 7 days
//
// ONE SHOP (kind SHOP): some of what it sells, best liked first. Every shop
// with enough to show has the same chance; whose turn it is changes every hour.
//
// A banner is only made when it is true and worth its room: at least three
// things that can be ordered now, and for the first sort from at least two
// shops. A new marketplace has none, and the feed simply goes on without.
//
// "Bought most" needs three different people for every thing in it. Fewer would
// be a guess, and could tell a shop's few customers about each other. The shop's
// own people do not count, nor does anybody who switched "Picks for you" off.
//
// Nothing here can be bought by a shop.
//
// While no real shop has a banner, one of Azaman's testing shops may show its
// own (kind SHOP, marked as testing), so the page can be tried. It is never in
// a banner that says anything about what people buy.
// =============================================================================
'use strict';

const { Prisma } = require('@prisma/client');
const priceService = require('../businessPriceService');
const order = require('./browseOrder');
const { cardsFor } = require('./browseCards');
const { utc, listedShopSql, JOINS, CATEGORY } = require('./browseSql');
const { boughtSql, notOff } = require('./ranking/itemFigures');

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const BOUGHT_DAYS = 30;
const BOUGHT_BY = 3;
const NEW_DAYS = 7;
const LOW_PRICE = Object.freeze({ FOOD_BEVERAGE: '40.00', RETAIL: '100.00' });
const CANDIDATES = 60;
const LEAST = 3;                    // things in one banner
const MOST = 8;                     // an app shows five, without what already turns at its top
const LEAST_SHOPS = 2;
const PER_SHOP = 2;
const SHOP_BANNERS = 3;

// The same for everybody and slow to change, so it is counted once in a while.
const KEEP_MS = 10 * 60 * 1000;
const counted = new Map();          // category -> { at, rows }

/** What the most people bought lately, most first: [{ id, shopId, reason }] */
async function boughtMost(prisma, category, now) {
    const kept = counted.get(category);
    if (kept && Math.abs(now.getTime() - kept.at) < KEEP_MS) return kept.rows;
    const rows = await prisma.$queryRaw`
        SELECT f."productId" AS id, f."businessProfileId" AS "shopId", 'BOUGHT_MOST' AS reason
          FROM (${boughtSql(now.getTime() - BOUGHT_DAYS * DAY)}) b
          JOIN "ItemFigures" f ON f."productId" = b.id AND f."category" = ${category} AND f."hasPicture"
          JOIN "BusinessProfile" own ON own."id" = f."businessProfileId" AND own."userId" <> b.who
         WHERE ${notOff('b.who')}
         GROUP BY 1, 2 HAVING count(DISTINCT b.who) >= ${BOUGHT_BY}
         ORDER BY count(DISTINCT b.who) DESC, max(b.at) DESC, 1 LIMIT ${CANDIDATES}`;
    counted.set(category, { at: now.getTime(), rows });
    return rows;
}

const lowPrice = (prisma, category, now) => prisma.$queryRaw`
    SELECT f."productId" AS id, f."businessProfileId" AS "shopId" FROM "ItemFigures" f
     WHERE f."category" = ${category} AND f."hasPicture" AND EXISTS (
        SELECT 1 FROM "BusinessPrice" price WHERE price."businessProductId" = f."productId"
           AND price."amountExact" <= ${new Prisma.Decimal(LOW_PRICE[category])} AND ${priceService.eligibleCurrentGhsPriceSql('price', now)})
     ORDER BY f."popularity" DESC, 1 LIMIT ${CANDIDATES}`;

const newest = (prisma, category, now) => prisma.$queryRaw`
    SELECT f."productId" AS id, f."businessProfileId" AS "shopId" FROM "ItemFigures" f
     WHERE f."category" = ${category} AND f."hasPicture" AND f."listedAt" > ${utc(now.getTime() - NEW_DAYS * DAY)}
     ORDER BY f."popularity" DESC, 1 LIMIT ${CANDIDATES}`;

/** The best liked things of some shops, shop by shop in this hour's order. */
const ofShops = (prisma, category, now) => prisma.$queryRaw`
    SELECT x."productId" AS id, x."businessProfileId" AS "shopId" FROM (
        SELECT f."productId", f."businessProfileId", f."popularity",
               row_number() OVER (PARTITION BY f."businessProfileId" ORDER BY f."popularity" DESC, f."productId") AS place,
               count(*) OVER (PARTITION BY f."businessProfileId") AS things,
               hashtextextended(f."businessProfileId", ${Math.floor(now.getTime() / HOUR)}::bigint) AS turn
          FROM "ItemFigures" f WHERE f."category" = ${category} AND f."hasPicture") x
     WHERE x.things >= ${LEAST} AND x.place <= ${MOST}
     ORDER BY x.turn, x."businessProfileId", x.place LIMIT ${SHOP_BANNERS * 4 * MOST}`;

/** The same of Azaman's testing shops, which have no figures and no popularity. */
const ofTestingShops = (prisma, category) => prisma.$queryRaw`
    SELECT p."id", p."businessProfileId" AS "shopId" FROM "BusinessProduct" p ${JOINS}
     WHERE b."isTesting" AND ${listedShopSql} AND ${CATEGORY} = ${category}
       AND jsonb_typeof(p."imageUrls") = 'array' AND jsonb_array_length(p."imageUrls") > 0
     ORDER BY p."businessProfileId", p."id" LIMIT ${MOST * 2}`;

/** One of every shop first, then a second of each: the more shops the better. */
function shareOut(rows, used) {
    const rounds = Array.from({ length: PER_SHOP }, () => []);
    const from = new Map();
    for (const row of rows) {
        const n = from.get(row.shopId) || 0;
        if (n >= PER_SHOP || used.has(row.id)) continue;
        from.set(row.shopId, n + 1);
        rounds[n].push(row);
    }
    return rounds.flat();
}

/** @param category RETAIL or FOOD_BEVERAGE, already checked by the caller */
async function bannersFor(prisma, category, { viewerId = null, now = new Date() } = {}) {
    const [bought, low, fresh, own] = await Promise.all([
        boughtMost(prisma, category, now), lowPrice(prisma, category, now), newest(prisma, category, now),
        ofShops(prisma, category, now),
    ]);
    const ids = [...new Set([...bought, ...low, ...fresh, ...own].map((r) => r.id))];
    const ok = await order.showable(prisma, ids, { viewerId, now });
    const used = new Set();
    const joined = [];
    for (const [kind, rows, more] of [
        ['BOUGHT_MOST', bought, {}],
        ['LOW_PRICE', low, { upTo: { amount: LOW_PRICE[category], currency: 'GHS' } }],
        ['NEW', fresh, {}],
    ]) {
        // A few more than shown: a hold or a damaged price can still take one out.
        const picked = shareOut(rows.filter((r) => ok.has(r.id)), used).slice(0, MOST * 2);
        // eslint-disable-next-line no-await-in-loop -- what one banner shows, the next leaves out
        const cards = (await cardsFor(prisma, picked, { viewerId, now })).filter((c) => c.state.canBuy && c.pictures.length > 0).slice(0, MOST);
        if (cards.length < LEAST || new Set(cards.map((c) => c.businessId)).size < LEAST_SHOPS) continue;
        for (const c of cards) used.add(c.id);
        joined.push({ kind, ...more, items: cards });
    }
    const bannersOf = async (rows) => {
        const shops = new Map();
        for (const c of await cardsFor(prisma, rows, { viewerId, now })) {
            if (!c.state.canBuy || c.pictures.length === 0) continue;
            if (!shops.has(c.businessId)) shops.set(c.businessId, []);
            shops.get(c.businessId).push(c);
        }
        return [...shops.values()].filter((items) => items.length >= LEAST).slice(0, SHOP_BANNERS)
            .map((items) => ({ kind: 'SHOP', items: items.slice(0, MOST) }));
    };
    let single = await bannersOf(own.filter((r) => ok.has(r.id) && !used.has(r.id)));
    if (single.length === 0 && joined.length === 0) {
        const testing = await ofTestingShops(prisma, category);
        const shown = await order.showable(prisma, testing.map((r) => r.id), { viewerId, now });
        single = await bannersOf(testing.filter((r) => shown.has(r.id)));
    }
    // One of each sort in turn.
    const banners = [];
    for (let i = 0; i < Math.max(joined.length, single.length); i += 1) {
        banners.push(...[joined[i], single[i]].filter(Boolean));
    }
    return { banners };
}

module.exports = { bannersFor, boughtMost, forget: () => counted.clear(), _internal: { shareOut, LOW_PRICE } };
