// services/marketplace/ranking/weights.js
// =============================================================================
// Every number the feed's ranking uses, in one place. Change them here only.
//
// A thing's score is the sum of PARTS x WEIGHTS. Every part is between 0 and 1
// (score.js says how each is worked out), so a weight is simply how much that
// reason may matter. The parts are stored with the feed a person was given, so
// "why was this shown" always has an answer (rankedList.explain).
//
// Nothing here can be bought: there is no part for money paid by a shop.
// =============================================================================
'use strict';

// Raise it with any change below: it is stored with every ranked feed.
const VERSION = 1;

const WEIGHTS = Object.freeze({
    taste: 3.0,        // like what they look at, save and buy
    shop: 2.0,         // from a shop they follow or keep coming back to
    together: 1.6,     // often bought with what they bought or saved
    near: 1.2,         // from a shop in their city
    popular: 1.5,      // people have been opening, saving and buying it lately
    fresh: 0.9,        // newly added
    start: 0.6,        // hardly seen by anybody yet
    picture: 0.8,      // has a picture to show
    chance: 0.5,       // a little luck, another for every session
    seen: -2.2,        // already shown to them, and they passed by
    had: -1.5,         // Shop only: they just bought this very thing
});
const PARTS = Object.freeze(Object.keys(WEIGHTS));

// How much one act says about a person's taste, and about a thing's popularity.
const ACTS = Object.freeze({ opened: 1, asked: 2, saved: 3, bought: 5 });

// So much of the above, and we are half sure of somebody's taste (score.js).
const SURE_AT = 3;

// An act counts half after this many days.
const HALF_LIFE_DAYS = Object.freeze({ taste: 21, popularity: 14, fresh: 14, seen: 3, had: 30 });

// How many things each source may bring.
const GATHER = Object.freeze({
    followed: 120, taste: 240, together: 80, near: 160, popular: 240, fresh: 120, newShops: 100, unseen: 120,
    perShop: 6,        // of one shop, from the sources that go shop by shop
    subcategories: 6,  // the person's strongest ones
});

const MIX = Object.freeze({
    size: 240,         // things in one ranked feed; after them comes the general order
    inARow: 2,         // of one shop
    sameKindInARow: 3, // of one subcategory
    window: 24,        // about one page
    perShopInWindow: 4,
    // One place in this many goes to something new or hardly seen, whatever its
    // score, so a new shop is seen as soon as it opens.
    fairStartEvery: 8,
    unseenBelow: 20,   // people who have had it on their screen
    newShopDays: 45,
});

module.exports = { VERSION, WEIGHTS, PARTS, ACTS, SURE_AT, HALF_LIFE_DAYS, GATHER, MIX };
