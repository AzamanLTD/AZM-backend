// services/marketplace/browseOrder.js
// =============================================================================
// The general order: everything in a view, mixed fairly, with no knowledge of
// the person or of what is popular. The feed ends in it (browseFeed.js), and is
// made of nothing else until the ranking has figures, and for a search.
//
// THE ORDER
//   Think of every shop as a pack of cards, shuffled, dealt one card a round.
//     place = (the thing's own random number, 0 to 1) x (how many things its
//             shop has in this view)
//   and the order is everything by place. A shop with 3 things and one with
//   3,000 therefore both show about one thing per round, so a new shop is seen
//   as often as a big one, and nothing a shop pays for or sells changes that.
//   The random number comes from the thing's id and the hour the person started
//   (`seed`), so it never moves while they scroll and is another mix later.
//   When the person's city is known, everything in it comes before the rest.
//   Azaman's testing shops come after every real one.
//   Then no more than two things in a row from one shop: a third waits until
//   another shop has been shown (dealOut).
//
// STABLE
//   A place depends only on the seed, the thing and the size of its shop's pack.
//   Things added after the person started are left out (`asOf`, rounded down to
//   five minutes, so a new thing joins the feed within that time), and a pack
//   still counts things that sell out, lose their price or are taken down while
//   they scroll. So those changes never repeat or skip another thing. One change
//   can: a shop putting its own things into other subcategories while somebody
//   scrolls one of them moves that shop's remaining things by a place.
// =============================================================================
'use strict';

const { Prisma } = require('@prisma/client');
const { utc, listedShopSql, wantedShopSql, JOINS, CATEGORY, withinSql, onShelfSql, pricedSql } = require('./browseSql');

const MAX_IN_A_ROW = 2;
const MAX_WAITING = 24;             // things held back for a later page
const SEED_MS = 60 * 60 * 1000;
const ASOF_MS = 5 * 60 * 1000;
const START = Object.freeze({ far: 0, place: -1, id: '' });

const likeText = (q) => `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

// The order of one view: its next `take` things after `after`. Nothing here
// depends on the viewer or on what is sold out, so everybody who browses the
// same view shares one order. Prices, sections and stock are looked at later and
// only for the few things that are next (checkSql).
function orderSql({ category, within, q, nearCity, seed, asOf }, after, take) {
    const inCity = (column) => Prisma.sql`(SELECT ${Prisma.raw(`l."${column}"`)} FROM "BusinessLocation" l
        WHERE l."isActive" AND lower(btrim(l."city")) = lower(${nearCity}))`;
    const far = nearCity
        ? Prisma.sql`CASE WHEN b."isTesting" THEN 2 WHEN (p."locationId" IS NULL AND p."businessProfileId" IN ${inCity('businessProfileId')})
              OR p."locationId" IN ${inCity('id')} THEN 0 ELSE 1 END`
        : Prisma.sql`CASE WHEN b."isTesting" THEN 2 ELSE 0 END`;
    return Prisma.sql`SELECT "id", shop_id AS "shopId", far, card * size AS place FROM (
        SELECT p."id", p."businessProfileId" AS shop_id, ${far} AS far,
               (hashtextextended(p."id", ${seed}::bigint) & 9007199254740991)::float8 / 9007199254740992 AS card,
               count(*) OVER (PARTITION BY p."businessProfileId")::float8 AS size
          FROM "BusinessProduct" p JOIN "BusinessProfile" b ON b."id" = p."businessProfileId"
         WHERE ${listedShopSql} AND p."createdAt" <= ${utc(asOf)} AND (p."isActive" OR p."updatedAt" > ${utc(asOf)})
           AND ${CATEGORY} = ${category}
           ${within ? Prisma.sql`AND ${withinSql(within)}` : Prisma.empty}
           ${q ? Prisma.sql`AND (p."name" ILIKE ${likeText(q)} OR p."description" ILIKE ${likeText(q)})` : Prisma.empty}
        ) dealt
     WHERE (far, card * size, "id") > (${after.far}::int, ${after.place}::float8, ${after.id}::text)
     ORDER BY far, place, "id" LIMIT ${take}`;
}

// Not one they asked not to see again.
const notHiddenSql = (viewerId) => (viewerId
    ? Prisma.sql`NOT EXISTS (SELECT 1 FROM "ItemInterest" i WHERE i."userId" = ${viewerId} AND i."productId" = p."id" AND i."hiddenAt" IS NOT NULL)`
    : Prisma.sql`true`);

// Which of these can be shown to this person now.
const checkSql = (ids, { viewerId = null, includeSoldOut = false, now }) => Prisma.sql`
    SELECT p."id" FROM "BusinessProduct" p ${JOINS}
     WHERE p."id" = ANY(${ids}::text[]) AND ${listedShopSql} AND ${wantedShopSql(viewerId)} AND ${notHiddenSql(viewerId)}
       AND ${onShelfSql({ includeSoldOut, now })} AND ${pricedSql(now)}`;

// ─── the order, remembered ───────────────────────────────────────────────────
//
// Working out an order reads every thing in the view; turning a page should
// not. So the first LIST_MAX things of an order are kept in this process. This
// is only a memory of a calculation: the same view, seed and asOf give the same
// order on any server at any time, so a page is right with or without it. asOf
// is rounded down to ASOF_MS so that people share one; a new thing is therefore
// in the feed within that time.
const LIST_MAX = 1500;
const LISTS_MAX = 60;
const lists = new Map(); // key -> { list: Promise<rows>, prisma }

function orderFrom(prisma, view) {
    const key = JSON.stringify([view.category, view.within, view.q, view.nearCity?.toLowerCase() ?? null, view.seed, view.asOf]);
    const known = lists.get(key);
    if (known && known.prisma === prisma) {
        lists.delete(key); lists.set(key, known); // most recently used last
        return known.list;
    }
    const list = prisma.$queryRaw(orderSql(view, START, LIST_MAX))
        .then((rows) => Object.assign(rows, { at: new Map(rows.map((r, i) => [r.id, i])) }));
    lists.set(key, { list, prisma });
    list.catch(() => { if (lists.get(key)?.list === list) lists.delete(key); });
    if (lists.size > LISTS_MAX) lists.delete(lists.keys().next().value);
    return list;
}

async function nextInOrder(prisma, view, after, take) {
    const list = await orderFrom(prisma, view);
    let from = after.id === '' ? 0 : (list.at.get(after.id) ?? -1) + 1;
    if (from === 0 && after.id !== '') {
        from = list.findIndex((r) => r.far > after.far || (r.far === after.far && r.place > after.place));
    }
    const whole = list.length < LIST_MAX;
    if (from >= 0 && (whole || from + take <= list.length)) return list.slice(from, from + take);
    return whole ? [] : prisma.$queryRaw(orderSql(view, after, take));
}

/**
 * Deals `limit` rows out of `rows` (already in order), never more than two in a
 * row from one shop while another shop is within reach. What is passed over
 * waits and goes first as soon as it may. Pure: the page and where it stopped.
 *
 * When only one shop is within reach its things are shown on, because holding
 * them back would hide them. `exhausted`: there is nothing after `rows`.
 */
function dealOut(rows, { limit, run = ['', 0], exhausted = true }) {
    const out = [];
    const waiting = rows.filter((r) => r.waited);
    const stream = rows.filter((r) => !r.waited);
    let [shop, count] = run;
    let next = 0;
    const show = (row) => {
        count = row.shopId === shop ? Math.min(count + 1, MAX_IN_A_ROW) : 1;
        shop = row.shopId;
        out.push(row);
    };
    const allowed = (row) => row.shopId !== shop || count < MAX_IN_A_ROW;
    while (out.length < limit) {
        const at = waiting.findIndex(allowed);
        if (at >= 0) { show(waiting.splice(at, 1)[0]); continue; }
        if (next < stream.length && waiting.length < MAX_WAITING) {
            const row = stream[next];
            next += 1;
            if (allowed(row)) show(row); else waiting.push(row);
            continue;
        }
        if (waiting.length === 0) break;
        show(waiting.shift());
    }
    return {
        out, waiting, run: [shop, count],
        last: next > 0 ? stream[next - 1] : null,
        unread: next < stream.length,
        more: waiting.length > 0 || next < stream.length || !exhausted,
    };
}

/** A new start: the hour's mix, of what was there when it began. */
const startOf = (now) => ({ seed: Math.floor(now.getTime() / SEED_MS), asOf: Math.floor(now.getTime() / ASOF_MS) * ASOF_MS });

/** The ids of these that can be shown to this person now. */
const showable = async (prisma, ids, options) => new Set(ids.length ? (await prisma.$queryRaw(checkSql(ids, options))).map((r) => r.id) : []);

module.exports = {
    START, MAX_IN_A_ROW, MAX_WAITING, startOf, nextInOrder, dealOut, showable, notHiddenSql, orderSql, checkSql,
    forget: () => lists.clear(), LIST_MAX, ASOF_MS,
};
