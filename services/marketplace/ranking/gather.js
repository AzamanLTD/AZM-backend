// services/marketplace/ranking/gather.js
// =============================================================================
// Which things are worth ranking for this person, from several places at once:
//
//   followed    shops they follow
//   taste       the subcategories they open, save and buy from most
//   together    what others had with the things they bought or saved
//   near        shops in their city
//   popular     what people are opening and buying lately
//   fresh       the newest things
//   newShops    shops that opened lately
//   unseen      things hardly anybody has seen, a different handful each time
//
// Every source reads a bounded number of rows from an index of ItemFigures; none
// reads a whole marketplace. The person's own acts are two or three short
// lookups by their id. Without any acts, the last five sources still make a
// good feed.
// =============================================================================
'use strict';

const { Prisma } = require('@prisma/client');
const { utc } = require('../browseSql');
const { GATHER, MIX } = require('./weights');
const { luck } = require('./score');

const DAY = 24 * 60 * 60 * 1000;

/** What this person did in this marketplace. See score.profileOf for the shape. */
async function factsOf(prisma, userId, category) {
    const [interests, bought, follows] = await Promise.all([
        prisma.$queryRaw`
            SELECT i."productId" AS id, i."businessProfileId" AS "shopId", f."subcategory", i."seenCount" AS seen, i."openedCount" AS opened,
                   i."askedCount" AS asked, i."lastSeenAt", i."lastOpenedAt", i."lastAskedAt", i."savedAt"
              FROM (SELECT * FROM "ItemInterest" WHERE "userId" = ${userId} ORDER BY "updatedAt" DESC LIMIT 400) i
              JOIN "ItemFigures" f ON f."productId" = i."productId" AND f."category" = ${category}`,
        prisma.$queryRaw`
            SELECT f."productId" AS id, f."businessProfileId" AS "shopId", f."subcategory", o."createdAt" AS at
              FROM (SELECT "id", "createdAt", "productId" FROM "BusinessOrder" WHERE "customerId" = ${userId} AND "status" IN ('PAID', 'DELIVERED', 'COMPLETED')
                     ORDER BY "createdAt" DESC LIMIT 40) o
              LEFT JOIN "BusinessOrderItem" oi ON oi."orderId" = o."id"
              JOIN "ItemFigures" f ON f."productId" = coalesce(oi."productId", o."productId") AND f."category" = ${category}`,
        prisma.businessFollower.findMany({ where: { customerId: userId }, orderBy: { createdAt: 'desc' }, take: 60, select: { businessProfileId: true } }),
    ]);
    return { interests, bought, follows: follows.map((f) => f.businessProfileId) };
}

const strongest = (map, n) => [...map].sort((a, b) => b[1] - a[1]).slice(0, n).map(([k]) => k);

/**
 * @returns things as score.partsOf reads them, each once
 */
async function gather(prisma, { category, within = null, nearCity = null, viewerId = null, profile, facts, seed, now }) {
    const G = GATHER;
    const kinds = strongest(profile.kinds, G.subcategories).filter((k) => !within || within.includes(k));
    const had = [...new Set([...facts.bought.map((b) => b.id), ...facts.interests.filter((i) => i.savedAt).map((i) => i.id)])].slice(0, 40);
    const here = within ? Prisma.sql`f."subcategory" = ANY(${within}::text[])` : Prisma.sql`true`;
    const mine = Prisma.sql`f."category" = ${category} AND ${here}`;
    const dice = Prisma.sql`(hashtextextended(f."productId", ${seed}::bigint) & 1023) / 1024.0`;
    // At most perShop of one shop out of the first rows of an index.
    const fromIndex = (order, read, take) => Prisma.sql`(SELECT id FROM (
        SELECT id, row_number() OVER (PARTITION BY shop ORDER BY at) AS nth, at FROM (
            SELECT f."productId" AS id, f."businessProfileId" AS shop, row_number() OVER (ORDER BY ${order}) AS at
              FROM "ItemFigures" f WHERE ${mine} ORDER BY ${order} LIMIT ${read}) first) x WHERE nth <= ${G.perShop} ORDER BY at LIMIT ${take})`;
    // The best few of each of these shops.
    const ofShops = (shops, take) => Prisma.sql`(SELECT x.id FROM (${shops}) shop(id), LATERAL (
        SELECT f."productId" AS id, f."popularity" + 0.4 * ${dice} AS rank FROM "ItemFigures" f
         WHERE f."businessProfileId" = shop.id AND ${mine} ORDER BY f."popularity" DESC LIMIT ${G.perShop}) x ORDER BY x.rank DESC LIMIT ${take})`;
    const from = luck('unseen', seed) * 0.9;
    const sources = [
        fromIndex(Prisma.sql`f."popularity" DESC`, G.popular * 4, G.popular),
        fromIndex(Prisma.sql`f."listedAt" DESC`, G.fresh * 8, G.fresh),
        ofShops(Prisma.sql`SELECT b."id" FROM "BusinessProfile" b WHERE b."createdAt" > ${utc(now.getTime() - MIX.newShopDays * DAY)}
            ORDER BY hashtextextended(b."id", ${seed}::bigint) LIMIT 60`, G.newShops),
        Prisma.sql`(SELECT id FROM (SELECT f."productId" AS id, f."seenBy" FROM "ItemFigures" f
            WHERE ${mine} AND f."dice" >= ${from}::float8 ORDER BY f."dice" LIMIT 1500) x WHERE "seenBy" < ${MIX.unseenBelow} LIMIT ${G.unseen})`,
    ];
    if (nearCity) sources.push(ofShops(Prisma.sql`SELECT "shopId" FROM near GROUP BY 1 ORDER BY hashtextextended("shopId", ${seed}::bigint) LIMIT 80`, G.near));
    if (facts.follows.length) sources.push(ofShops(Prisma.sql`SELECT unnest(${facts.follows}::text[])`, G.followed));
    if (kinds.length) {
        sources.push(Prisma.sql`(SELECT x.id FROM unnest(${kinds}::text[]) kind, LATERAL (
            SELECT f."productId" AS id FROM "ItemFigures" f WHERE f."category" = ${category} AND f."subcategory" = kind
             ORDER BY f."popularity" DESC LIMIT ${Math.ceil(G.taste / kinds.length)}) x)`);
    }
    if (had.length) sources.push(Prisma.sql`(SELECT id FROM together ORDER BY score DESC LIMIT ${G.together})`);
    return prisma.$queryRaw`
        WITH near AS (SELECT l."businessProfileId" AS "shopId", l."id" FROM "BusinessLocation" l
                       WHERE l."isActive" AND lower(btrim(l."city")) = lower(${nearCity || ''})),
        together AS (SELECT "otherId" AS id, max("score") AS score FROM "ItemPair" WHERE "productId" = ANY(${had}::text[]) GROUP BY 1),
        found AS (${Prisma.join(sources, ' UNION ')})
        SELECT f."productId" AS id, f."businessProfileId" AS "shopId", f."subcategory", f."popularity", f."seenBy", f."hasPicture", f."listedAt", f."shopSince",
               CASE WHEN f."locationId" IS NULL THEN f."businessProfileId" IN (SELECT "shopId" FROM near)
                    ELSE f."locationId" IN (SELECT "id" FROM near) END AS near,
               coalesce(together.score, 0) AS together
          FROM found JOIN "ItemFigures" f ON f."productId" = found.id LEFT JOIN together ON together.id = found.id
         WHERE ${mine} ${viewerId ? Prisma.sql`AND NOT EXISTS (SELECT 1 FROM "BusinessRecommendationFeedback" less
                WHERE less."businessProfileId" = f."businessProfileId" AND less."userId" = ${viewerId} AND less."feedbackType" = 'SHOW_LESS')
           AND NOT EXISTS (SELECT 1 FROM "ItemInterest" i WHERE i."userId" = ${viewerId} AND i."productId" = f."productId" AND i."hiddenAt" IS NOT NULL)`
        : Prisma.empty}`;
}

module.exports = { factsOf, gather };
