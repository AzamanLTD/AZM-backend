// services/marketplace/browseCards.js
// =============================================================================
// What an app is sent about a thing for sale: one shape for the feed, the
// carousel, "more like this" and the saved list, and the state of one thing.
//
// Price, stock, opening hours and holds are read here, when the answer is made.
// Money: only a confirmed cedi price (businessPriceService) puts a thing here.
// =============================================================================
'use strict';

const { Prisma } = require('@prisma/client');
const logger = require('../../src/config/logger');
const priceService = require('../businessPriceService');
const { picturesOf } = require('../pictureInfo');
const discovery = require('./discoveryService');
const { testingTag } = require('../testingBusiness');
const { thingState } = require('./thingState');
const { keptForSomebodyElse } = require('./itemHold');
const { servedSql, nowMinutes, JOINS } = require('./browseSql');

const { serializeVariantGhs, publicLogoUrl, publicAccentColor } = discovery._internal;
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

const cardsSql = (ids, { now, nearCity = null, viewerId = null }) => Prisma.sql`
    SELECT p."id", p."name", p."isAvailable", p."stockQty", p."preparationMins", p."createdAt", p."imageUrls",
           p."variants", p."modifierGroups", COALESCE(p."category", b."category")::text AS category,
           b."id" AS "businessId", b."bizId", b."businessName", b."isTesting", b."logoUrl", b."brandAccentColor", b."adAccentColor",
           x."id" AS "subcategoryId", x."label" AS "subcategoryLabel", s."availableFrom", s."availableTo",
           (s."id" IS NULL OR ${servedSql('s', nowMinutes(now))}) AS served,
           (p."isActive" AND NOT b."isSuspended" AND NOT b."isPausedByOwner"
              AND (p."outOfStockDisplay" <> 'HIDE' OR p."stockQty" IS NULL OR p."stockQty" > 0)
              AND (s."id" IS NULL OR s."isActive") AND (p."locationId" IS NULL OR loc."isActive")) AS "onSale",
           COALESCE(loc."city", (SELECT l."city" FROM "BusinessLocation" l
               WHERE l."businessProfileId" = b."id" AND l."isActive" AND l."city" IS NOT NULL
               ORDER BY (lower(btrim(l."city")) = lower(${nearCity || ''})) DESC, l."isPrimary" DESC, l."id" LIMIT 1)) AS city,
           (SELECT array_agg(price."amountExact"::text) FROM "BusinessPrice" price
             WHERE price."businessProductId" = p."id" AND ${priceService.eligibleCurrentGhsPriceSql('price', now)}) AS prices,
           (SELECT json_agg(json_build_object('url', i."url", 'width', i."width", 'height', i."height", 'color', i."color"))
              FROM "PictureInfo" i
             WHERE i."url" IN (SELECT value FROM jsonb_array_elements_text(
                 CASE WHEN jsonb_typeof(p."imageUrls") = 'array' THEN p."imageUrls" ELSE '[]'::jsonb END) LIMIT 8)) AS pictures,
           ${viewerId ? Prisma.sql`EXISTS (SELECT 1 FROM "ItemInterest" i
               WHERE i."userId" = ${viewerId} AND i."productId" = p."id" AND i."savedAt" IS NOT NULL)` : Prisma.sql`false`} AS saved
      FROM "BusinessProduct" p ${JOINS}
      LEFT JOIN "CatalogSectionTaxonomy" x ON x."id" = COALESCE(p."subcategory", s."taxonomy") AND x."isOffered" AND x."isActive"
     WHERE p."id" = ANY(${ids}::text[])`;

// The one confirmed cedi price as exact text, or null. Two at once means a
// damaged table: the thing is left out rather than one of them picked.
function priceOf(row) {
    const prices = row.prices || [];
    if (prices.length > 1) {
        logger.error(`[browse] product ${row.id} has ${prices.length} current cedi prices; left out`);
        return null;
    }
    return prices.length ? priceService.pesewasToGhsString(priceService.toPesewas(new Prisma.Decimal(prices[0]))) : null;
}

// Do its sizes and add-ons hold up against the price? (discoveryService: a
// damaged set of options takes the thing out, never the page.)
function optionsOf(row, amount) {
    try {
        return { ok: true, has: serializeVariantGhs(row.variants, row.modifierGroups, amount) !== null };
    } catch (err) {
        if (!(err instanceof priceService.BusinessPriceError)) throw err;
        logger.warn(`[browse] product ${row.id} left out: its options are damaged (${err.code})`);
        return { ok: false };
    }
}

const stateOf = (row, amount, kept) => thingState(row, {
    onSale: Boolean(row.onSale && amount), served: row.served,
    window: { from: row.availableFrom ?? null, to: row.availableTo ?? null }, kept: kept.get(row.id),
});

// The field names are those of GET /items where the two say the same thing, so
// one reader in the app serves both.
function card(row, amount, hasOptions, kept, extra) {
    return {
        id: row.id,
        businessId: row.businessId,
        bizId: row.bizId,
        businessName: row.businessName,
        ...testingTag(row),
        businessLogoUrl: publicLogoUrl(row.logoUrl),
        businessAccentColor: publicAccentColor(row),
        businessCategory: row.category,
        item: { name: row.name },
        pricing: { amount, currency: 'GHS' },
        subcategory: row.subcategoryId ? { id: row.subcategoryId, label: row.subcategoryLabel } : null,
        pictures: picturesOf(row.imageUrls, new Map((row.pictures || []).map((p) => [p.url, p]))),
        state: stateOf(row, amount, kept),
        hasOptions,
        preparationMins: row.preparationMins,
        city: row.city,
        addedAt: row.createdAt.toISOString(),
        saved: row.saved,
        ...extra,
    };
}

async function readRows(prisma, ids, { viewerId, now, nearCity = null }) {
    if (ids.length === 0) return { rows: new Map(), kept: new Map() };
    const [rows, kept] = await Promise.all([
        prisma.$queryRaw(cardsSql(ids, { now, nearCity, viewerId })),
        keptForSomebodyElse(prisma, ids, viewerId),
    ]);
    return { rows: new Map(rows.map((r) => [r.id, r])), kept };
}

/** @param picked [{ id, far?, reason? }] in the order to show */
async function cardsFor(prisma, picked, { viewerId = null, now, nearCity = null }) {
    const { rows, kept } = await readRows(prisma, picked.map((r) => r.id), { viewerId, now, nearCity });
    const cards = [];
    for (const { id, far, reason } of picked) {
        const row = rows.get(id);
        const amount = row && priceOf(row);
        if (!amount) continue; // gone since the first query
        const options = optionsOf(row, amount);
        if (!options.ok) continue;
        cards.push(card(row, amount, options.has, kept, { nearby: nearCity && far !== undefined ? far === 0 : null, reason: reason || null }));
    }
    return cards;
}

/** Null when there is no such thing. */
async function stateNow(prisma, id, { viewerId = null, now = new Date() } = {}) {
    if (!ID_RE.test(String(id))) return null;
    const { rows, kept } = await readRows(prisma, [id], { viewerId, now });
    const row = rows.get(id);
    if (!row) return null;
    const amount = priceOf(row);
    return { id, state: stateOf(row, amount, kept), pricing: amount ? { amount, currency: 'GHS' } : null };
}

module.exports = { cardsFor, stateNow, cardsSql, ID_RE };
