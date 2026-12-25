'use strict';

// =============================================================================
// The offer shown with a product, on every public place that lists or opens
// one (offerFor / offersFor):
//
//   offer: null | {
//     id, name,
//     kind          'PERCENT' | 'AMOUNT' | 'BUY_GET'
//     percentOff    '20'       amountOffGhs '15.00'
//     buy, get      buy 2, get 1
//     minSpendGhs, firstOrderOnly, perCustomerLimit   what it asks for
//     wasGhs, nowGhs           the price of one piece before and now
//     endsAt
//   }
//
// nowGhs is a promise: it is what one piece costs in the basket and on the
// order (promotionService, PRICE OFFERS). It is null when the offer depends on
// the rest of the basket or on who buys; say its words then, not a price.
// An offer that needs a code is not here: the code is not for everybody.
//
// Shops only. A dish is also sold on a table's bill, which takes no offers, so
// a price said on the menu would not be true there.
// =============================================================================

const logger = require('../src/config/logger');
const promotions = require('./promotionService');
const { PROFILE_SELECT, resolveExperience } = require('./marketplace/merchantExperience');

const KINDS = Object.freeze({ PERCENT: 'PERCENT', FLAT: 'AMOUNT', BUY_X_GET_Y: 'BUY_GET' });

function view(row, price) {
    const p = promotions.publicPromotionView(row);
    return {
        id: p.id,
        name: p.name,
        kind: KINDS[p.discountType],
        percentOff: p.discountType === 'PERCENT' ? p.discountValue : null,
        amountOffGhs: p.discountType === 'FLAT' ? p.amountOffGhs : null,
        buy: p.discountType === 'BUY_X_GET_Y' ? p.buyQuantity : null,
        get: p.discountType === 'BUY_X_GET_Y' ? p.getQuantity : null,
        minSpendGhs: p.minSpendGhs,
        firstOrderOnly: p.scope === 'FIRST_TIME',
        perCustomerLimit: p.perCustomerLimit,
        wasGhs: price ? price.was.toFixed(2) : null,
        nowGhs: price ? price.now.toFixed(2) : null,
        endsAt: p.endDate,
    };
}

/** The offer on one piece at this price, from the promotions running at its shop. */
function offerFor(running, productId, priceGhs) {
    if (!running || priceGhs == null) return null;
    const price = promotions.priceOnOffer(running, productId, priceGhs);
    if (price) return view(price.promotion, price);
    const other = running.find((p) => p.code == null && !promotions.isPriceOffer(p) && promotions.hasUsesLeft(p)
        && promotions.usableIn(p, 'GHS') && promotions.covers(p, productId));
    return other ? view(other, null) : null;
}

/** The automatic promotions running now, soonest to end first, for those of these businesses that are shops: id -> rows. */
async function runningAtShops(prisma, businessIds, now) {
    const rows = await prisma.businessPromotion.findMany({
        where: { ...promotions.runningWhere({ in: businessIds }, now), code: null },
        orderBy: [{ endDate: 'asc' }, { id: 'asc' }],
    });
    if (!rows.length) return new Map();
    const profiles = await prisma.businessProfile.findMany({
        where: { id: { in: [...new Set(rows.map((row) => row.businessProfileId))] } }, select: PROFILE_SELECT,
    });
    return new Map(profiles.filter((profile) => resolveExperience(profile).vertical === 'RETAIL')
        .map((profile) => [profile.id, rows.filter((row) => row.businessProfileId === profile.id)]));
}

/**
 * For a page of products, [{ id, businessProfileId, priceGhs }]: product id ->
 * offer or null. A page is never taken down by this read; it shows no offers then.
 */
async function offersFor(prisma, products, now = new Date()) {
    const priced = (products || []).filter((p) => p && p.priceGhs != null);
    if (!priced.length) return new Map();
    try {
        const running = await runningAtShops(prisma, [...new Set(priced.map((p) => p.businessProfileId))], now);
        return new Map(priced.map((p) => [p.id, offerFor(running.get(p.businessProfileId), p.id, p.priceGhs)]));
    } catch (err) {
        logger.warn({ err: err && err.message }, '[productOffers] offers could not be read; shown without them');
        return new Map();
    }
}

/** The same, put on the rows as `offer`. */
async function withOffers(prisma, rows, businessProfileId = null) {
    const offers = await offersFor(prisma, rows.map((row) => ({
        id: row.id, priceGhs: row.priceGhs, businessProfileId: businessProfileId ?? row.businessProfileId,
    })));
    for (const row of rows) row.offer = offers.get(row.id) ?? null;
    return rows;
}

module.exports = { offerFor, offersFor, withOffers };
