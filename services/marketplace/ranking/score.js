// services/marketplace/ranking/score.js
// =============================================================================
// Scoring and mixing. No database here: the same input gives the same feed, so
// every rule can be tested and every place in a feed can be explained.
//
//   profileOf   a person's acts      -> what they like, which shops, what they saw
//   partsOf     one thing + profile  -> its parts, each 0 to 1
//   scoreOf     parts                -> one number
//   mix         scored things        -> the order they are shown in
//   reasonOf    parts                -> the one reason worth telling the person
// =============================================================================
'use strict';

const { WEIGHTS, PARTS, ACTS, HALF_LIFE_DAYS, SURE_AT, MIX } = require('./weights');

const DAY = 24 * 60 * 60 * 1000;
const clamp = (n) => Math.max(0, Math.min(1, n));
const ageDays = (at, now) => (at ? Math.max(0, now.getTime() - new Date(at).getTime()) / DAY : Infinity);
const half = (days, life) => (Number.isFinite(days) ? 0.5 ** (days / life) : 0);

/** 0 to 1 from an id and a seed: the same every time, different for every seed. */
function luck(id, seed) {
    let h = 2166136261 ^ seed;
    for (let i = 0; i < id.length; i += 1) h = Math.imul(h ^ id.charCodeAt(i), 16777619);
    h ^= h >>> 15; h = Math.imul(h, 2246822507); h ^= h >>> 13;
    return (h >>> 0) / 4294967296;
}

// The strongest is nearly 1 and the rest in proportion, but only as far as there
// is something to go by: one opened thing is a hint, not a taste.
const inProportion = (sums) => {
    const top = Math.max(0, ...sums.values());
    const known = [...sums.values()].reduce((a, b) => a + b, 0);
    const sure = known / (known + SURE_AT);
    return new Map(top > 0 ? [...sums].map(([k, v]) => [k, (v / top) * sure]) : []);
};

/**
 * @param facts.interests [{ id, shopId, subcategory, seen, opened, asked, saved, lastSeenAt, lastOpenedAt, lastAskedAt, savedAt }]
 * @param facts.bought    [{ id, shopId, subcategory, at }]
 * @param facts.follows   [shopId]
 */
function profileOf({ interests = [], bought = [], follows = [] } = {}, now) {
    const kinds = new Map();
    const shops = new Map();
    const seen = new Map();
    const had = new Map();
    const learn = (thing, weight) => {
        if (weight <= 0) return;
        if (thing.subcategory) kinds.set(thing.subcategory, (kinds.get(thing.subcategory) || 0) + weight);
        shops.set(thing.shopId, (shops.get(thing.shopId) || 0) + weight);
    };
    const act = (at) => half(ageDays(at, now), HALF_LIFE_DAYS.taste);
    for (const i of interests) {
        learn(i, ACTS.opened * Math.min(i.opened, 5) * act(i.lastOpenedAt) + ACTS.asked * Math.min(i.asked, 3) * act(i.lastAskedAt)
            + ACTS.saved * act(i.savedAt));
        // Passed by: seen, and never opened. Four times is a clear no for now.
        if (i.opened === 0 && !i.savedAt) seen.set(i.id, clamp(i.seen / 4) * half(ageDays(i.lastSeenAt, now), HALF_LIFE_DAYS.seen * Math.max(1, i.seen)));
    }
    for (const b of bought) {
        learn(b, ACTS.bought * act(b.at));
        had.set(b.id, Math.max(had.get(b.id) || 0, half(ageDays(b.at, now), HALF_LIFE_DAYS.had)));
    }
    const shopLiking = inProportion(shops);
    return {
        kinds: inProportion(kinds),
        shops: new Map([...[...shopLiking].map(([id, v]) => [id, v * 0.8]), ...follows.map((id) => [id, 1])]),
        follows: new Set(follows), seen, had,
    };
}

/**
 * @param thing { id, shopId, subcategory, popularity, listedAt, seenBy, hasPicture, near, together }
 */
function partsOf(thing, profile, { now, seed, category }) {
    return {
        taste: clamp(profile.kinds.get(thing.subcategory) || 0),
        shop: clamp(profile.shops.get(thing.shopId) || 0),
        together: clamp(thing.together || 0),
        near: thing.near ? 1 : 0,
        popular: clamp(thing.popularity),
        fresh: half(ageDays(thing.listedAt, now), HALF_LIFE_DAYS.fresh),
        start: clamp(1 - thing.seenBy / MIX.unseenBelow),
        picture: thing.hasPicture ? 1 : 0,
        chance: luck(thing.id, seed),
        seen: clamp(profile.seen.get(thing.id) || 0),
        // People eat the same dish again; they do not buy the same shoes again.
        had: category === 'RETAIL' ? clamp(profile.had.get(thing.id) || 0) : 0,
    };
}

const scoreOf = (parts) => PARTS.reduce((sum, part) => sum + WEIGHTS[part] * parts[part], 0);

const isStarting = (thing, now) => thing.seenBy < MIX.unseenBelow
    && (ageDays(thing.shopSince, now) <= MIX.newShopDays || ageDays(thing.listedAt, now) <= MIX.newShopDays);

/**
 * Best first, but never more than two in a row from one shop, three in a row of
 * one kind, or four from one shop on a page, while something else is there. One
 * place in eight goes to something new that hardly anybody has seen. When only
 * one shop is left the list ends there; the general order shows the rest.
 *
 * @param scored [{ id, shopId, subcategory, score, starting, ... }] in any order
 */
function mix(scored, { size = MIX.size, seed = 0 } = {}) {
    const byScore = [...scored].sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : 1));
    // Among beginners it is a draw, not a contest, so no beginner is always last.
    const beginners = byScore.filter((t) => t.starting).sort((a, b) => luck(a.id, seed + 1) - luck(b.id, seed + 1));
    const taken = new Set();
    const out = [];
    const first = (queue, mustFit) => {
        const lately = new Map();
        for (const x of out.slice(-(MIX.window - 1))) lately.set(x.shopId, (lately.get(x.shopId) || 0) + 1);
        const run = out.slice(-MIX.inARow);
        const twice = run.length === MIX.inARow && run.every((x) => x.shopId === run[0].shopId) ? run[0].shopId : null;
        const kinds = out.slice(-MIX.sameKindInARow);
        const thrice = kinds.length === MIX.sameKindInARow && kinds.every((x) => x.subcategory === kinds[0].subcategory) ? kinds[0].subcategory : null;
        let fallback = null;
        for (const t of queue) {
            if (taken.has(t.id) || t.shopId === twice) continue;
            if ((lately.get(t.shopId) || 0) < MIX.perShopInWindow && !(thrice && t.subcategory === thrice)) return t;
            fallback = fallback || t;
        }
        return mustFit ? null : fallback;
    };
    while (out.length < size && out.length < scored.length) {
        const fairPlace = out.length % MIX.fairStartEvery === MIX.fairStartEvery / 2;
        const picked = (fairPlace && first(beginners, true)) || first(byScore, false);
        if (!picked) break;
        taken.add(picked.id);
        out.push(picked);
    }
    return out;
}

// What an app may say under a thing. Only what the person would recognise.
const REASONS = Object.freeze({
    shop: 'SHOP_YOU_LIKE', taste: 'LIKE_WHAT_YOU_VIEWED', together: 'BOUGHT_TOGETHER', near: 'NEAR_YOU', popular: 'POPULAR', fresh: 'NEW',
});
const SAID_FROM = Object.freeze({ shop: 0.5, taste: 0.5, together: 0.3, near: 1, popular: 0.35, fresh: 0.6 });

/** The strongest reason that is strong enough to be true, or null. */
function reasonOf(parts, { followed = false } = {}) {
    if (followed) return 'SHOP_YOU_FOLLOW';
    const [best] = Object.keys(REASONS).filter((part) => parts[part] >= SAID_FROM[part])
        .sort((a, b) => WEIGHTS[b] * parts[b] - WEIGHTS[a] * parts[a]);
    return best ? REASONS[best] : null;
}

module.exports = { profileOf, partsOf, scoreOf, isStarting, mix, reasonOf, luck };
