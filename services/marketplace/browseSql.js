// services/marketplace/browseSql.js
// =============================================================================
// The conditions every browsing query is built from: which shops, things and
// prices a customer may see now. Said once, so the feed, "more like this", the
// subcategory list and the state of one thing can never disagree.
//
// Every statement names the product p, its shop b, its section s and its branch
// loc (JOINS). Money: only a confirmed cedi price (businessPriceService) counts.
// =============================================================================
'use strict';

const { Prisma } = require('@prisma/client');
const priceService = require('../businessPriceService');

const utc = (ms) => Prisma.sql`(to_timestamp(${ms}::float8 / 1000) AT TIME ZONE 'UTC')`;

// A shop customers can find, Azaman's own testing shops among them. Those come
// after every real shop, carry their mark, and are in nothing that is counted.
const listedShopSql = Prisma.sql`(NOT b."isSuspended" AND NOT b."isPausedByOwner" AND b."isPubliclyDiscoverable")`;
// A real shop: the only kind that is ranked, counted or called popular.
const openShopSql = Prisma.sql`(${listedShopSql} AND NOT b."isTesting")`;

// Not one this person asked to see less of.
const wantedShopSql = (viewerId) => (viewerId
    ? Prisma.sql`NOT EXISTS (SELECT 1 FROM "BusinessRecommendationFeedback" f
          WHERE f."businessProfileId" = p."businessProfileId" AND f."userId" = ${viewerId} AND f."feedbackType" = 'SHOW_LESS')`
    : Prisma.sql`true`);

// Same rule as discoveryService.sectionWindowOpen: no times = always; a time
// that cannot be read = closed; from after to = across midnight.
const minutesSql = (column) => Prisma.sql`CASE WHEN btrim(${column}) ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'
    THEN split_part(btrim(${column}), ':', 1)::int * 60 + split_part(btrim(${column}), ':', 2)::int END`;
const servedSql = (alias, nowMinutes) => {
    const from = Prisma.raw(`"${alias}"."availableFrom"`);
    const to = Prisma.raw(`"${alias}"."availableTo"`);
    return Prisma.sql`(CASE
        WHEN ${from} IS NULL AND ${to} IS NULL THEN true
        WHEN (${from} IS NOT NULL AND ${minutesSql(from)} IS NULL) OR (${to} IS NOT NULL AND ${minutesSql(to)} IS NULL) THEN false
        WHEN ${from} IS NULL THEN ${nowMinutes} <= ${minutesSql(to)}
        WHEN ${to} IS NULL THEN ${nowMinutes} >= ${minutesSql(from)}
        WHEN ${minutesSql(from)} <= ${minutesSql(to)} THEN ${nowMinutes} BETWEEN ${minutesSql(from)} AND ${minutesSql(to)}
        ELSE ${nowMinutes} >= ${minutesSql(from)} OR ${nowMinutes} <= ${minutesSql(to)} END)`;
};
const nowMinutes = (now) => now.getUTCHours() * 60 + now.getUTCMinutes(); // Ghana keeps UTC all year

const JOINS = Prisma.sql`JOIN "BusinessProfile" b ON b."id" = p."businessProfileId"
      LEFT JOIN "CatalogSection" s ON s."id" = p."catalogSectionId"
      LEFT JOIN "BusinessLocation" loc ON loc."id" = p."locationId"`;

const CATEGORY = Prisma.sql`COALESCE(p."category", b."category")::text`;
// Its own subcategory, else its section's, else none.
const SUBCATEGORY = Prisma.sql`COALESCE(p."subcategory", NULLIF(s."taxonomy", 'UNMAPPED'))`;
const withinSql = (within) => Prisma.sql`(p."subcategory" = ANY(${within}::text[]) OR (p."subcategory" IS NULL
    AND p."catalogSectionId" = ANY(ARRAY(SELECT x."id" FROM "CatalogSection" x WHERE x."taxonomy" = ANY(${within}::text[])))))`;

// On the shelf now: not taken down, its section open, its branch open, and in
// stock (or, when asked, sold out but not hidden by the shop).
const onShelfSql = ({ includeSoldOut = false, now }) => Prisma.sql`(p."isActive"
    AND (p."catalogSectionId" IS NULL OR (s."isActive" AND ${servedSql('s', nowMinutes(now))}))
    AND (p."locationId" IS NULL OR loc."isActive")
    AND ${includeSoldOut
        ? Prisma.sql`(p."outOfStockDisplay" <> 'HIDE' OR p."stockQty" IS NULL OR p."stockQty" > 0)`
        : Prisma.sql`(p."isAvailable" AND (p."stockQty" IS NULL OR p."stockQty" > 0))`})`;

const pricedSql = (now) => Prisma.sql`EXISTS (SELECT 1 FROM "BusinessPrice" price
    WHERE price."businessProductId" = p."id" AND ${priceService.eligibleCurrentGhsPriceSql('price', now)})`;

module.exports = {
    utc, listedShopSql, openShopSql, wantedShopSql, servedSql, nowMinutes, JOINS, CATEGORY, SUBCATEGORY, withinSql, onShelfSql, pricedSql,
};
