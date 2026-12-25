// services/marketplace/similarItems.js
// =============================================================================
// "More like this", for the page of one thing.
// =============================================================================
'use strict';

const { Prisma } = require('@prisma/client');
const priceService = require('../businessPriceService');
const { listedShopSql, wantedShopSql, JOINS, CATEGORY, SUBCATEGORY, withinSql, onShelfSql } = require('./browseSql');
const { limitOf } = require('./browseSubcategories');
const { dealOut, notHiddenSql } = require('./browseOrder');
const { cardsFor, ID_RE } = require('./browseCards');

const PER_SHOP = 6;
const LOOKAHEAD = 24;               // extra rows read, to find another shop

const COMMON_WORDS = new Set(['and', 'the', 'for', 'with', 'from', 'new', 'one', 'two', 'per', 'pcs', 'set', 'pack', 'piece', 'pieces',
    'size', 'small', 'medium', 'large', 'big', 'yards', 'yard', 'quality', 'best', 'free', 'original']);

const sourceSql = (id, now) => Prisma.sql`
    SELECT p."name", p."businessProfileId" AS "shopId", b."isTesting", ${CATEGORY} AS category, ${SUBCATEGORY} AS sub,
           (SELECT max(price."amountExact")::float8 FROM "BusinessPrice" price
             WHERE price."businessProductId" = p."id" AND ${priceService.eligibleCurrentGhsPriceSql('price', now)}) AS amount
      FROM "BusinessProduct" p ${JOINS} WHERE p."id" = ${id}`;

/** The words of a name worth looking for: up to six, no sizes or filler. */
function wordsOf(name) {
    const words = String(name).toLowerCase().split(/[^\p{L}\p{N}]+/u)
        .filter((w) => w.length >= 3 && !/^\d/.test(w) && !COMMON_WORDS.has(w));
    return [...new Set(words)].slice(0, 6);
}

// Other shops first, then the thing's own shop. Within each: shared words, a
// near price (a thing at twice the price is as far off as one at half), bought
// or saved by the same people, and a little for what is popular. Same
// subcategory always; without one, things of the same marketplace that share a
// word. A few from each shop, so one big shop cannot fill the list. Things of a
// testing shop are only like other things of testing shops.
function similarSql({ id, source, viewerId, now, take }) {
    const words = wordsOf(source.name);
    const shared = Prisma.sql`(SELECT count(*)::int FROM unnest(${words}::text[]) w WHERE strpos(' ' || lower(p."name"), ' ' || w) > 0)`;
    return Prisma.sql`WITH near AS (
        SELECT p."id", p."businessProfileId" AS shop_id, 1.5 * ${shared}
               - coalesce(least(abs(ln(price."amountExact"::float8 / ${source.amount}::float8)), 3), 1.5)
               + 2 * coalesce(pair."score", 0) + 0.5 * coalesce(figures."popularity", 0) AS score
          FROM "BusinessProduct" p ${JOINS}
          LEFT JOIN "ItemPair" pair ON pair."productId" = ${id} AND pair."otherId" = p."id"
          LEFT JOIN "ItemFigures" figures ON figures."productId" = p."id"
          JOIN "BusinessPrice" price ON price."businessProductId" = p."id" AND ${priceService.eligibleCurrentGhsPriceSql('price', now)}
         WHERE p."id" <> ${id} AND ${listedShopSql} AND (${source.isTesting} OR NOT b."isTesting") AND ${wantedShopSql(viewerId)} AND ${notHiddenSql(viewerId)} AND ${CATEGORY} = ${source.category}
           AND ${onShelfSql({ now })}
           AND ${source.sub ? withinSql([source.sub]) : Prisma.sql`${shared} > 0`}),
    ranked AS (SELECT near.*, row_number() OVER (PARTITION BY shop_id ORDER BY score DESC, "id") AS nth FROM near)
    SELECT "id", shop_id AS "shopId", shop_id = ${source.shopId} AS own, 0 AS far FROM ranked WHERE nth <= ${PER_SHOP}
     ORDER BY own, score DESC, "id" LIMIT ${take}`;
}

/** Null when there is no such thing. */
async function similarTo(prisma, id, query = {}, { viewerId = null, now = new Date() } = {}) {
    const limit = limitOf(query.limit);
    if (!ID_RE.test(String(id))) return null;
    const [source] = await prisma.$queryRaw(sourceSql(id, now));
    if (!source) return null;
    const rows = await prisma.$queryRaw(similarSql({ id, source, viewerId, now, take: limit + LOOKAHEAD }));
    // Other shops are dealt out among themselves before the thing's own shop.
    const others = dealOut(rows.filter((r) => !r.own), { limit });
    const own = rows.filter((r) => r.own).slice(0, limit - others.out.length);
    return { items: await cardsFor(prisma, [...others.out, ...own], { viewerId, now, nearCity: null }) };
}

module.exports = { similarTo, _internal: { similarSql, sourceSql, wordsOf } };
