// services/marketplace/itemHold.js
// =============================================================================
// Is a thing being kept for somebody else at this moment?
//
// THE ONE PLACE where the hold on an item (the five minutes a buyer has while
// they pay) meets browsing. Everything that tells a person whether they can buy
// a thing now (services/marketplace/thingState.js, the feed, "more like this",
// GET /api/discovery/items/:id/state) asks keptForSomebodyElse and nothing else.
//
// Holds are not built yet, so nothing is kept. When they are, answer here:
//   in:  the product ids on the page, and the viewer (null when not signed in)
//   out: Map(productId -> { until: Date }) with only the things that CANNOT be
//        bought now because everything left is held by other people. A thing the
//        viewer holds, or one with some left over, is not in the map.
// One query for the whole list: a page asks once.
// =============================================================================
'use strict';

// eslint-disable-next-line no-unused-vars
async function keptForSomebodyElse(prisma, productIds, viewerId = null) {
    return new Map();
}

module.exports = { keptForSomebodyElse };
