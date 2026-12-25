// services/marketplace/ranking/itemFigures.js
// =============================================================================
// The figures the feed ranks by, worked out in the background so that opening
// the feed never has to add up what everybody did.
//
//   ItemFigures   one row per thing on sale: how popular lately, how many people
//                 have seen it, when it and its shop came, its marketplace.
//   ItemPair      things the same people had: "often bought with this".
//
// Popularity is about people, not clicks: each person counts once per act, an
// act counts half after 14 days, the shop's own people do not count, and neither
// do walk-in sales at the till (nobody is behind them). Two parts: how much is
// happening, and how often those who see it do something with it, which lets a
// good thing of a small shop stand beside a big one's.
//
// A person who switched "Picks for you" off is in none of these figures.
//
// Prices, stock and opening hours are never read from here: they are looked at
// when a page is made.
// =============================================================================
'use strict';

const { Prisma } = require('@prisma/client');
const { utc, openShopSql, CATEGORY, SUBCATEGORY } = require('../browseSql');
const { ACTS, HALF_LIFE_DAYS } = require('./weights');

const LOOK_BACK_DAYS = 90;
const PAIRS_BACK_DAYS = 180;
const PAIRS_EACH = 12;
const DAY = 24 * 60 * 60 * 1000;

const notOff = (column) => Prisma.sql`${Prisma.raw(column)} NOT IN (SELECT "userId" FROM "PrivacyChoice" WHERE NOT "personalFeed")`;
// Paid for, whatever happened to the delivery since.
const BOUGHT = Prisma.sql`o."status" IN ('PAID', 'DELIVERED', 'COMPLETED') AND o."customerId" IS NOT NULL`;
// Both kinds of order: with lines, and the older one-thing order.
const boughtSql = (since) => Prisma.sql`
    SELECT oi."productId" AS id, o."customerId" AS who, o."createdAt" AS at
      FROM "BusinessOrder" o JOIN "BusinessOrderItem" oi ON oi."orderId" = o."id" WHERE ${BOUGHT} AND o."createdAt" > ${utc(since)}
    UNION ALL
    SELECT o."productId", o."customerId", o."createdAt" FROM "BusinessOrder" o WHERE ${BOUGHT} AND o."productId" IS NOT NULL AND o."createdAt" > ${utc(since)}`;

/** Brings ItemFigures up to date. Only rows that changed are written. */
async function refreshFigures(prisma, now = new Date()) {
    const since = now.getTime() - LOOK_BACK_DAYS * DAY;
    const today = Math.floor(now.getTime() / DAY);
    const fading = (column) => Prisma.sql`coalesce(power(0.5, extract(epoch FROM ${utc(now.getTime())} - ${Prisma.raw(column)}) / 86400.0 / ${HALF_LIFE_DAYS.popularity}::float8), 0)`;
    const written = await prisma.$executeRaw`
        WITH did AS (
            SELECT i."productId" AS id, count(*) FILTER (WHERE i."seenCount" > 0)::int AS seen,
                   count(*) FILTER (WHERE i."openedCount" > 0)::int AS opened, count(i."savedAt")::int AS saved,
                   sum(${ACTS.opened}::float8 * ${fading('i."lastOpenedAt"')} + ${ACTS.asked}::float8 * ${fading('i."lastAskedAt"')}
                       + ${ACTS.saved}::float8 * ${fading('i."savedAt"')}) AS acts
              FROM "ItemInterest" i JOIN "BusinessProfile" own ON own."id" = i."businessProfileId" AND own."userId" <> i."userId"
             WHERE i."updatedAt" > ${utc(since)} AND ${notOff('i."userId"')}
             GROUP BY 1),
        bought AS (
            SELECT id, count(*)::int AS people, sum(${ACTS.bought}::float8 * ${fading('at')}) AS acts
              FROM (SELECT id, who, max(at) AS at FROM (${boughtSql(since)}) b WHERE ${notOff('who')} GROUP BY 1, 2) each
             GROUP BY 1),
        figures AS (
            SELECT p."id", p."businessProfileId", ${CATEGORY} AS category, ${SUBCATEGORY} AS subcategory, p."locationId",
                   coalesce(did.seen, 0) AS seen, coalesce(did.opened, 0) AS opened, coalesce(did.saved, 0) AS saved, coalesce(bought.people, 0) AS bought,
                   -- Nothing at all is saved for a thing listed without pictures: that is "no", not unknown.
                   coalesce(jsonb_typeof(p."imageUrls") = 'array' AND jsonb_array_length(p."imageUrls") > 0, false) AS picture,
                   p."createdAt" AS listed, b."createdAt" AS since,
                   0.6 * (1 - exp(-(coalesce(did.acts, 0) + coalesce(bought.acts, 0)) / 12.0))
                   + 0.4 * least(1, 4.0 * (coalesce(did.opened, 0) + 2 * coalesce(did.saved, 0) + 3 * coalesce(bought.people, 0)) / (coalesce(did.seen, 0) + 30.0))
                   -- Equals change places every day, so the first in a list is not always the same.
                   + 0.02 * (hashtextextended(p."id", ${today}::bigint) & 1023) / 1024.0 AS popularity
              FROM "BusinessProduct" p JOIN "BusinessProfile" b ON b."id" = p."businessProfileId"
              LEFT JOIN "CatalogSection" s ON s."id" = p."catalogSectionId"
              LEFT JOIN did ON did.id = p."id" LEFT JOIN bought ON bought.id = p."id"
             WHERE p."isActive" AND ${openShopSql})
        INSERT INTO "ItemFigures" AS f ("productId", "businessProfileId", "category", "subcategory", "locationId", "seenBy", "openedBy", "savedBy",
                                        "boughtBy", "hasPicture", "listedAt", "shopSince", "dice", "popularity", "updatedAt")
        SELECT "id", "businessProfileId", category, subcategory, "locationId", seen, opened, saved, bought, picture, listed, since,
               (hashtextextended("id", 0) & 1048575) / 1048576.0, least(popularity, 1), ${utc(now.getTime())}
          FROM figures
        ON CONFLICT ("productId") DO UPDATE SET
            "category" = excluded."category", "subcategory" = excluded."subcategory", "locationId" = excluded."locationId",
            "seenBy" = excluded."seenBy", "openedBy" = excluded."openedBy", "savedBy" = excluded."savedBy", "boughtBy" = excluded."boughtBy",
            "hasPicture" = excluded."hasPicture", "listedAt" = excluded."listedAt", "shopSince" = excluded."shopSince",
            "popularity" = excluded."popularity", "updatedAt" = excluded."updatedAt"
        WHERE abs(f."popularity" - excluded."popularity") > 0.005
           OR (f."category", f."subcategory", f."locationId", f."seenBy", f."openedBy", f."savedBy", f."boughtBy", f."hasPicture")
              IS DISTINCT FROM (excluded."category", excluded."subcategory", excluded."locationId", excluded."seenBy", excluded."openedBy",
                                excluded."savedBy", excluded."boughtBy", excluded."hasPicture")`;
    const removed = await prisma.$executeRaw`
        DELETE FROM "ItemFigures" f WHERE NOT EXISTS (SELECT 1 FROM "BusinessProduct" p JOIN "BusinessProfile" b ON b."id" = p."businessProfileId"
            WHERE p."id" = f."productId" AND p."isActive" AND ${openShopSql})`;
    return { written, removed };
}

/**
 * What the same people bought or saved. A pair needs two different people, so
 * nobody's own basket can be read out of it.
 */
async function refreshPairs(prisma, now = new Date()) {
    const since = now.getTime() - PAIRS_BACK_DAYS * DAY;
    const at = utc(now.getTime());
    const written = await prisma.$executeRaw`
        WITH had AS (
            SELECT DISTINCT who, id FROM (${boughtSql(since)}) b WHERE ${notOff('who')}
            UNION SELECT i."userId", i."productId" FROM "ItemInterest" i WHERE i."savedAt" > ${utc(since)} AND ${notOff('i."userId"')}),
        -- One person with a thousand things would make a million pairs.
        few AS (SELECT who, id FROM (SELECT who, id, row_number() OVER (PARTITION BY who ORDER BY hashtextextended(id, 0)) AS n FROM had) x WHERE n <= 60),
        people AS (SELECT id, count(*)::float8 AS n FROM few GROUP BY id),
        pairs AS (SELECT a.id, b.id AS other, count(*)::float8 AS n FROM few a JOIN few b ON b.who = a.who AND b.id <> a.id GROUP BY 1, 2 HAVING count(*) >= 2),
        best AS (SELECT pairs.id, other, pairs.n / sqrt(x.n * y.n) AS score,
                        row_number() OVER (PARTITION BY pairs.id ORDER BY pairs.n / sqrt(x.n * y.n) DESC, other) AS place
                   FROM pairs JOIN people x ON x.id = pairs.id JOIN people y ON y.id = other)
        INSERT INTO "ItemPair" ("productId", "otherId", "score", "updatedAt")
        SELECT id, other, score, ${at} FROM best WHERE place <= ${PAIRS_EACH}
        ON CONFLICT ("productId", "otherId") DO UPDATE SET "score" = excluded."score", "updatedAt" = excluded."updatedAt"`;
    await prisma.$executeRaw`DELETE FROM "ItemPair" WHERE "updatedAt" < ${at}`;
    return { written };
}

module.exports = { refreshFigures, refreshPairs, boughtSql, notOff };
