'use strict';
// =============================================================================
// The Shop and Eat feeds, the parts that need no database:
//   - what makes a thing score, and that every score can be explained;
//   - mixing: no shop takes over, beginners get their places, nothing is lost;
//   - dealing a page out: never three in a row from one shop;
//   - a cursor is a stranger's input, and only Shop and Eat have a feed;
//   - the state of one thing now;
//   - the routes: hidden while the switch is off, and what they refuse.
// The feed itself runs on real PostgreSQL in browse-feed.pg.test.js.
// =============================================================================

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const fs = require('fs');
const path = require('path');
const express = require('express');
const request = require('supertest');
const { dealOut } = require('../services/marketplace/browseOrder');
const { encodeCursor, decodeCursor, parseFeedParams, viewKey } = require('../services/marketplace/browseFeed')._internal;
const { thingState } = require('../services/marketplace/thingState');
const { WEIGHTS, PARTS, MIX } = require('../services/marketplace/ranking/weights');
const { profileOf, partsOf, scoreOf, isStarting, mix, reasonOf } = require('../services/marketplace/ranking/score');
const { _internal: { pack, unpack } } = require('../services/marketplace/ranking/rankedList');
const refresh = require('../services/marketplace/ranking/refresh');

const NOW = new Date('2026-12-24T12:00:00Z');
const ago = (days) => new Date(NOW.getTime() - days * 86_400_000);
const HOW = { now: NOW, seed: 1, category: 'RETAIL' };
const thing = (over = {}) => ({
    id: 't', shopId: 's', subcategory: 'SHOES', popularity: 0.2, listedAt: ago(200), shopSince: ago(400), seenBy: 500, hasPicture: true, near: false, together: 0, ...over,
});
const interest = (over = {}) => ({
    id: 'i', shopId: 'x', subcategory: 'SHOES', seen: 0, opened: 0, asked: 0, lastSeenAt: null, lastOpenedAt: null, lastAskedAt: null, savedAt: null, ...over,
});
const scored = (one, facts = {}, how = HOW) => partsOf(one, profileOf(facts, NOW), how);

describe('what makes a thing score', () => {
    test('every part is between 0 and 1, whatever comes in, and the score is their weighted sum', () => {
        const wild = scored(thing({ popularity: 7, together: 3, seenBy: 0, listedAt: ago(-3) }), {
            interests: Array.from({ length: 50 }, (_, i) => interest({ id: `i${i}`, opened: 900, asked: 900, lastOpenedAt: NOW, lastAskedAt: NOW, savedAt: NOW })),
        });
        expect(Object.keys(wild).sort()).toEqual([...PARTS].sort());
        for (const value of Object.values(wild)) { expect(value).toBeGreaterThanOrEqual(0); expect(value).toBeLessThanOrEqual(1); }
        expect(scoreOf(wild)).toBeCloseTo(PARTS.reduce((sum, p) => sum + WEIGHTS[p] * wild[p], 0), 10);
    });

    test('there is no part for what a shop pays', () => {
        expect(PARTS.join(' ')).not.toMatch(/paid|boost|promot|sponsor|fee|spend/i);
    });

    test('what somebody saved says more than what they opened, what they bought more still, and old acts fade', () => {
        const other = interest({ id: 'o', subcategory: 'BAGS', opened: 1, lastOpenedAt: NOW });
        const taste = (facts) => scored(thing(), facts).taste;
        const opened = taste({ interests: [other, interest({ opened: 1, lastOpenedAt: ago(21) })] });
        const openedNow = taste({ interests: [other, interest({ opened: 1, lastOpenedAt: NOW })] });
        const saved = taste({ interests: [other, interest({ savedAt: NOW })] });
        const bought = taste({ interests: [other], bought: [{ id: 'b', shopId: 'x', subcategory: 'SHOES', at: NOW }] });
        expect(opened).toBeLessThan(openedNow);
        expect(openedNow).toBeLessThan(saved);
        expect(saved).toBeLessThan(bought);
    });

    test('one opened thing is a hint: it does not take over the feed', () => {
        const parts = scored(thing(), { interests: [interest({ opened: 1, lastOpenedAt: NOW })] });
        expect(parts.taste).toBeCloseTo(0.25, 5);
        expect(reasonOf(parts)).not.toBe('LIKE_WHAT_YOU_VIEWED');
    });

    test('a thing passed by again and again goes down, and comes back after a while; an opened one does not', () => {
        const seen = (over) => scored(thing({ id: 'i' }), { interests: [interest({ seen: 4, lastSeenAt: NOW, ...over })] }).seen;
        expect(seen({})).toBe(1);
        expect(seen({ seen: 1 })).toBe(0.25);
        expect(seen({ lastSeenAt: ago(60) })).toBeLessThan(0.05);
        expect(seen({ opened: 1, lastOpenedAt: NOW })).toBe(0);
    });

    test('the same shoes again right after buying them: no. The same dish again: yes', () => {
        const facts = { bought: [{ id: 't', shopId: 's', subcategory: 'SHOES', at: ago(1) }] };
        expect(scored(thing(), facts).had).toBeGreaterThan(0.9);
        expect(scored(thing(), facts, { ...HOW, category: 'FOOD_BEVERAGE' }).had).toBe(0);
    });

    test('the reason said is one the person would recognise, or none', () => {
        const none = Object.fromEntries(PARTS.map((p) => [p, 0]));
        expect(reasonOf(none)).toBeNull();
        expect(reasonOf({ ...none, chance: 1, picture: 1, start: 1 })).toBeNull();
        expect(reasonOf({ ...none, popular: 0.9, fresh: 0.7 })).toBe('POPULAR');
        expect(reasonOf({ ...none, shop: 1, popular: 0.9 }, { followed: true })).toBe('SHOP_YOU_FOLLOW');
        expect(reasonOf({ ...none, near: 1, popular: 0.1 })).toBe('NEAR_YOU');
    });

    test('a kept list gives back its places, parts and reasons', () => {
        const parts = scored(thing({ near: true }), { follows: ['s'] });
        const [row] = unpack({ id: 'l', ranked: JSON.parse(JSON.stringify(pack([{ id: 't', shopId: 's', parts }]))) }).rows;
        expect(row).toMatchObject({ id: 't', shopId: 's', far: 0, reason: 'SHOP_YOU_FOLLOW' });
        for (const p of PARTS) expect(row.parts[p]).toBeCloseTo(parts[p], 2);
    });
});

describe('mixing', () => {
    const many = (shopId, n, score, over = {}) => Array.from({ length: n }, (_, i) => ({
        id: `${shopId}-${i}`, shopId, subcategory: `K${i % 5}`, score: score - i / 1000, starting: false, ...over,
    }));
    const inWindow = (list, size) => Math.max(...list.map((_, i) => {
        const count = {};
        for (const t of list.slice(i, i + size)) count[t.shopId] = (count[t.shopId] || 0) + 1;
        return Math.max(...Object.values(count));
    }));

    test('a big shop with the best scores fills four places of a page, not all', () => {
        const list = mix([...many('big', 300, 9), ...Array.from({ length: 30 }, (_, s) => many(`small${s}`, 5, 1)).flat()], { size: 100 });
        expect(list).toHaveLength(100);
        expect(inWindow(list, MIX.window)).toBe(MIX.perShopInWindow);
        expect(inWindow(list, 3)).toBeLessThan(3);
        expect(new Set(list.map((t) => t.id)).size).toBe(100);
    });

    test('never four of one kind in a row while there is another', () => {
        const list = mix(Array.from({ length: 60 }, (_, i) => ({ id: `t${i}`, shopId: `s${i}`, subcategory: i < 40 ? 'SHOES' : 'BAGS', score: 60 - i, starting: false })));
        list.slice(0, 50).forEach((_, i) => {
            const four = list.slice(i, i + 4).map((t) => t.subcategory);
            if (i + 4 <= 50) expect(new Set(four).size).toBeGreaterThan(1);
        });
    });

    test('one place in eight is a beginner\'s, however low it scores, and a draw decides which', () => {
        const things = [...Array.from({ length: 60 }, (_, s) => many(`old${s}`, 3, 5)).flat(), ...Array.from({ length: 40 }, (_, s) => many(`new${s}`, 1, 0, { starting: true })).flat()];
        const beginners = (seed) => mix(things, { size: 80, seed }).map((t, i) => [t, i]).filter(([t]) => t.starting);
        expect(beginners(1).map(([, i]) => i % MIX.fairStartEvery)).toEqual(Array(10).fill(MIX.fairStartEvery / 2));
        expect(beginners(1).map(([t]) => t.id)).not.toEqual(beginners(2).map(([t]) => t.id));
    });

    test('when only one shop is left the list ends, and the same input gives the same list', () => {
        const things = [...many('a', 20, 5), ...many('b', 1, 1)];
        const list = mix(things);
        expect(list.map((t) => t.shopId).join('')).toBe('aabaa');
        expect(mix([...things].reverse())).toEqual(list);
    });

    test('a beginner is new, or of a new shop, and hardly seen', () => {
        expect(isStarting(thing({ seenBy: 0 }), NOW)).toBe(false);
        expect(isStarting(thing({ seenBy: 0, listedAt: ago(3) }), NOW)).toBe(true);
        expect(isStarting(thing({ seenBy: 0, shopSince: ago(3) }), NOW)).toBe(true);
        expect(isStarting(thing({ seenBy: 21, shopSince: ago(3) }), NOW)).toBe(false);
    });
});

describe('dealing a page out', () => {
    const rows = (text) => [...text].map((shopId, i) => ({ id: `${shopId}${i}`, shopId, far: 0, place: i }));
    const shops = (page) => page.out.map((r) => r.shopId).join('');

    test('a third thing in a row waits until another shop has been shown', () => {
        const page = dealOut(rows('aaaabbc'), { limit: 7 });
        expect(shops(page)).toBe('aabaabc');
        expect(new Set(page.out.map((r) => r.id)).size).toBe(7);
        expect(page.more).toBe(false);
    });

    test('what still waits is carried to the next page, and so is the run', () => {
        const first = dealOut(rows('aaab'), { limit: 2 });
        expect(shops(first)).toBe('aa');
        const next = dealOut(rows('aaab').slice(2), { limit: 2, run: first.run });
        expect(shops(next)).toBe('ba');
    });

    test('when there is only one shop its things are still shown', () => {
        expect(shops(dealOut(rows('aaaaa'), { limit: 5 }))).toBe('aaaaa');
    });

    test('more is false only at the very end', () => {
        expect(dealOut(rows('ab'), { limit: 2, exhausted: false }).more).toBe(true);
        expect(dealOut(rows('ab'), { limit: 2, exhausted: true }).more).toBe(false);
        expect(dealOut(rows('abc'), { limit: 2, exhausted: true }).more).toBe(true);
    });
});

describe('the cursor', () => {
    const view = viewKey(parseFeedParams({ category: 'RETAIL' }));
    const good = {
        view, list: 'l1', n: 24, seed: 7, asOf: Date.now(), far: 0, place: 3.5, id: 'abc',
        waiting: [{ id: 'w1', shopId: 's1', far: 1, reason: 'POPULAR' }, { id: 'w2', shopId: 's1', far: 0, reason: null }], run: ['s1', 2],
    };

    test('comes back as it went out', () => {
        expect(decodeCursor(encodeCursor(good), view)).toEqual(good);
    });

    test('belongs to one view: another category or filter refuses it', () => {
        const cursor = encodeCursor(good);
        expect(parseFeedParams({ category: 'RETAIL', cursor }).cursor).toEqual(good);
        for (const other of [{ category: 'FOOD_BEVERAGE' }, { category: 'RETAIL', q: 'x' }, { category: 'RETAIL', nearCity: 'Accra' }, { category: 'RETAIL', subcategory: 'SHOES' }]) {
            expect(() => parseFeedParams({ ...other, cursor })).toThrow(expect.objectContaining({ field: 'cursor' }));
        }
    });

    test.each([
        ['not base64 JSON', 'zzz'],
        ['too long', 'A'.repeat(5000)],
        ['a day old', encodeCursor({ ...good, asOf: Date.now() - 25 * 3600 * 1000 })],
        ['from the future', encodeCursor({ ...good, asOf: Date.now() + 3600 * 1000 })],
        ['a place that is no number', encodeCursor({ ...good, place: 'x' })],
        ['a list that is no id', encodeCursor({ ...good, list: '../x' })],
        ['before the start', encodeCursor({ ...good, n: -1 })],
        ['too many waiting', encodeCursor({ ...good, waiting: Array(30).fill(good.waiting[0]) })],
        ['words for a reason', encodeCursor({ ...good, waiting: [{ ...good.waiting[0], reason: 'Buy now!' }] })],
        ['an id that is not one', encodeCursor({ ...good, id: "a'; drop" })],
        ['a run of nine', encodeCursor({ ...good, run: ['s1', 9] })],
    ])('refuses one that is %s', (_name, raw) => {
        expect(decodeCursor(raw, view)).toBeNull();
    });
});

describe('what may be asked', () => {
    const shop = { category: 'RETAIL' };
    test.each([
        ['limit', { ...shop, limit: '0' }], ['limit', { ...shop, limit: '51' }], ['category', {}], ['category', { category: 'NOPE' }],
        ['category', { category: 'HOSPITALITY' }], ['category', { category: 'LOGISTICS' }], ['category', { category: 'FUEL' }], ['category', { category: 'REAL_ESTATE' }],
        ['q', { ...shop, q: 'x'.repeat(101) }], ['subcategory', { ...shop, subcategory: Array.from({ length: 11 }, (_, i) => `S${i}`) }],
    ])('%s is refused by name', (field, query) => {
        expect(() => parseFeedParams(query)).toThrow(expect.objectContaining({ field }));
    });
});

describe('one thing now', () => {
    const until = new Date('2026-12-24T18:05:00Z');
    test.each([
        ['can be bought', { isAvailable: true, stockQty: null }, {}, 'CAN_BUY', {}],
        ['last ones', { isAvailable: true, stockQty: 2 }, {}, 'LAST_ONES', { left: 2 }],
        ['sold out by count', { isAvailable: true, stockQty: 0 }, {}, 'SOLD_OUT', {}],
        ['sold out by hand', { isAvailable: false, stockQty: 9 }, {}, 'SOLD_OUT', {}],
        ['kept for somebody else', { isAvailable: true, stockQty: 1 }, { kept: { until } }, 'KEPT', { keptUntil: until.toISOString() }],
        ['not served now', { isAvailable: true, stockQty: null }, { served: false, window: { from: '06:00', to: '11:00' } }, 'NOT_NOW', { servedFrom: '06:00', servedUntil: '11:00' }],
        ['not for sale', { isAvailable: true, stockQty: 4 }, { onSale: false }, 'NOT_FOR_SALE', {}],
    ])('%s', (_name, product, facts, code, extra) => {
        expect(thingState(product, facts)).toEqual({ code, canBuy: ['CAN_BUY', 'LAST_ONES'].includes(code), left: null, keptUntil: null, servedFrom: null, servedUntil: null, ...extra });
    });
});

test('the release step makes the tables the migration makes', () => {
    const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
    expect(read('infra/install-app-schema-overlay.js')).toContain("name: '20261224235800_feed_ranking', created: ['BrowseSession']");
    expect(read('prisma/migrations/20261224235800_feed_ranking/migration.sql')).not.toMatch(/\b(DROP|UPDATE "|ALTER)\b/);
});

describe('behind the switch', () => {
    const app = express();
    app.set('prisma', { nothing: true });
    app.use('/api/discovery', require('../routes/discoveryRoutes'));
    const before = process.env.AZM_MARKETPLACE_DISCOVERY_ENABLED;
    afterEach(() => {
        if (before === undefined) delete process.env.AZM_MARKETPLACE_DISCOVERY_ENABLED; else process.env.AZM_MARKETPLACE_DISCOVERY_ENABLED = before;
    });

    test('off: every address is hidden and the background work does nothing', async () => {
        delete process.env.AZM_MARKETPLACE_DISCOVERY_ENABLED;
        for (const p of ['/subcategories', '/feed?category=RETAIL', '/carousel?category=RETAIL', '/banners?category=RETAIL', '/items/abc/similar', '/items/abc/state', '/saved']) {
            const res = await request(app).get(`/api/discovery${p}`);
            expect([p, res.status]).toEqual([p, 404]);
        }
        expect(await refresh.often({})).toBeNull();
    });

    test('on: a wrong parameter is named, an unknown thing is 404, and our fault says nothing of why', async () => {
        process.env.AZM_MARKETPLACE_DISCOVERY_ENABLED = 'true';
        const wrong = await request(app).get('/api/discovery/feed?category=FUEL');
        expect([wrong.status, wrong.body.field]).toEqual([422, 'category']);
        const unknown = await request(app).get('/api/discovery/items/no%20such/state');
        expect([unknown.status, unknown.body.code]).toEqual([404, 'ITEM_NOT_FOUND']);
        const broken = await request(app).get('/api/discovery/carousel?category=RETAIL');
        expect([broken.status, broken.body]).toEqual([500, { success: false, message: 'Internal server error' }]);
    });
});
