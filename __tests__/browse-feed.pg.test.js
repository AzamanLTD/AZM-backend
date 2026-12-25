'use strict';
// =============================================================================
// The Shop and Eat feeds on real PostgreSQL:
//   - who and what may be in one, and only in the marketplace asked for;
//   - never three in a row from one shop, and a new shop gets its places;
//   - scrolling repeats and skips nothing while things sell out, are added,
//     are taken down, and while the person looks at things;
//   - what somebody likes, follows and hid changes their feed, and only theirs;
//   - "Picks for you" off, signed out and brand new people get the shared feed;
//   - it works with no figures at all, and says why each thing is there;
//   - the carousel, more like this, saved things and the state of one.
// =============================================================================

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { PrismaClient } = require('@prisma/client');
const prices = require('../services/businessPriceService');
const privacy = require('../services/privacyChoices');
const signals = require('../services/marketplace/itemSignals');
const { browseFeed, carousel, feedBanners, savedItems, forget } = require('../services/marketplace/browseFeed');
const { similarTo } = require('../services/marketplace/similarItems');
const { stateNow } = require('../services/marketplace/browseCards');
const lists = require('../services/marketplace/ranking/rankedList');
const { refreshFigures, refreshPairs } = require('../services/marketplace/ranking/itemFigures');
const { ensureTaxonomyRows } = require('../infra/lib/taxonomyRows');

const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const MARK = 'FeedT';
const DAY = 86_400_000;

run('the feed (real PostgreSQL)', () => {
    let db;
    let n = 0;
    const next = () => { n += 1; return `${Date.now()}${n}`; };

    async function clean() {
        const mine = { businessProfile: { businessName: { startsWith: MARK } } };
        await db.browseSession.deleteMany({});
        await db.businessOrder.deleteMany({ where: mine });
        await db.businessPrice.deleteMany({ where: { businessProduct: mine } });
        await db.businessProduct.deleteMany({ where: mine });
        await db.pictureInfo.deleteMany({ where: { url: { startsWith: 'https://feed.test/' } } });
        await db.businessProfile.deleteMany({ where: { businessName: { startsWith: MARK } } });
        await db.user.deleteMany({ where: { username: { startsWith: MARK } } });
    }
    beforeAll(async () => { db = new PrismaClient(); await ensureTaxonomyRows(db); });
    beforeEach(async () => { await clean(); forget(); }, 90_000);
    afterAll(async () => { await clean(); await db.$disconnect(); });

    const person = () => { const id = next(); return db.user.create({ data: { username: `${MARK}${id}`, email: `${id}@t.test`, password: 'x' } }); };
    async function shop({ category = 'RETAIL', city = null, days = 200, ...data } = {}) {
        const owner = await person();
        const profile = await db.businessProfile.create({
            data: { userId: owner.id, businessName: `${MARK} ${next()}`, bizId: `BIZ-F${String(next()).slice(-15)}`, category, createdAt: new Date(Date.now() - days * DAY), ...data },
        });
        if (city) await db.businessLocation.create({ data: { businessProfileId: profile.id, label: 'Main', address: 'x', city, isPrimary: true } });
        return profile;
    }
    async function thing(biz, name = 'Thing', { price = '10.00', days = 100, ...data } = {}) {
        const id = next();
        const product = await db.businessProduct.create({
            data: { businessProfileId: biz.id, name, slug: `${MARK}-${id}`, imageUrls: [`https://feed.test/${id}.jpg`], createdAt: new Date(Date.now() - days * DAY), ...data },
        });
        if (price) {
            await prices.setPrice(db, {
                businessProductId: product.id, amountGhs: price, currency: 'GHS', scope: 'DEFAULT', locationId: null,
                confirm: true, confirmedByType: 'BUSINESS', confirmedById: '1', note: MARK,
            });
        }
        return product;
    }
    const things = async (biz, count, data) => { const out = []; for (let i = 0; i < count; i += 1) out.push(await thing(biz, `Thing ${i}`, data)); return out; };
    const did = (user, items, kind) => signals.recordBatch(db, user.id, { batchId: next(), events: items.map((i) => ({ itemId: i.id, kind })) });
    const buy = (user, item, days = 1) => db.businessOrder.create({
        data: {
            businessProfileId: item.businessProfileId, customerId: user.id, status: 'DELIVERED', orderRef: next(), title: MARK, currency: 'GHS', amountGhs: '10.00',
            createdAt: new Date(Date.now() - days * DAY),
            items: { create: [{ productId: item.id, name: item.name, unitPriceGhs: '10.00', lineTotalGhs: '10.00' }] },
        },
    });
    const feed = (query = {}, viewer = null) => browseFeed(db, { category: 'RETAIL', ...query }, { viewerId: viewer?.id ?? null });
    const ids = (page) => page.items.map((i) => i.id);
    async function scroll(query, viewer, between = async () => {}) {
        const all = [];
        let cursor;
        for (let page = 0; page < 60; page += 1) {
            const answer = await feed({ limit: 5, ...query, ...(cursor ? { cursor } : {}) }, viewer);
            all.push(...answer.items);
            if (!answer.nextCursor) return all;
            cursor = answer.nextCursor;
            await between(page, all);
        }
        throw new Error('the feed does not end');
    }
    const tripled = (items) => items.some((x, i) => i > 1 && items[i - 1].businessId === x.businessId && items[i - 2].businessId === x.businessId);

    // ─── who and what ────────────────────────────────────────────────────────

    test.each([[true], [false]])('only what can be bought now, in the marketplace asked for (figures there: %s)', async (figures) => {
        const good = await shop();
        const shown = await thing(good, 'Shown');
        const soldOut = await thing(good, 'Sold out', { stockQty: 0 });
        await thing(good, 'No price', { price: null });
        await thing(good, 'Taken down', { isActive: false });
        await thing(good, 'Hidden when out', { stockQty: 0, outOfStockDisplay: 'HIDE' });
        for (const closed of [{ isSuspended: true }, { isPausedByOwner: true }, { isPubliclyDiscoverable: false }]) await thing(await shop(closed), 'Closed shop');
        const dish = await thing(await shop({ category: 'FOOD_BEVERAGE' }), 'Jollof');
        await thing(await shop({ category: 'HOSPITALITY' }), 'Room');
        if (figures) await refreshFigures(db);
        expect(ids(await feed())).toEqual([shown.id]);
        expect(ids(await feed({ category: 'FOOD_BEVERAGE' }))).toEqual([dish.id]);
        forget();
        const all = await feed({ includeSoldOut: 'true' });
        expect(ids(all).sort()).toEqual([shown.id, soldOut.id].sort());
        expect(all.items.find((i) => i.id === soldOut.id).state).toMatchObject({ code: 'SOLD_OUT', canBuy: false });
    });

    test.each([[true], [false]])("Azaman's testing shops come after every real shop, marked, and in nothing that is counted (figures there: %s)", async (figures) => {
        const testing = await shop({ isTesting: true, city: 'Accra' });
        const drawn = await things(testing, 4, { subcategory: 'SHOES' });
        const real = await things(await shop({ city: 'Kumasi' }), 2, { subcategory: 'BAGS' });
        if (figures) await refreshFigures(db);
        for (const query of [{}, { nearCity: 'Accra' }]) {
            const seen = await scroll(query);
            expect(seen.map((i) => i.isTesting === true)).toEqual([false, false, true, true, true, true]);
            expect(new Set(seen.map((i) => i.id)).size).toBe(6);
            expect(seen.every((i) => !i.isTesting || i.reason === null)).toBe(true);
        }
        expect(await db.itemFigures.count({ where: { businessProfileId: testing.id } })).toBe(0);
        // Like other things of testing shops, never "more like" a real one.
        expect((await similarTo(db, real[0].id)).items.some((i) => i.isTesting)).toBe(false);
        expect((await similarTo(db, drawn[0].id)).items).toHaveLength(3);
        // The one shop with a banner to show, and only while no real shop has one.
        const banners = async () => { forget(); return (await feedBanners(db, { category: 'RETAIL' })).banners; };
        expect((await banners()).map((x) => [x.kind, x.items.every((i) => i.isTesting)])).toEqual([['SHOP', true]]);
        await things(await shop(), 3);
        await refreshFigures(db);
        const now = await banners();
        expect(now.length).toBeGreaterThan(0);
        expect(now.some((x) => x.items.some((i) => i.isTesting))).toBe(false);
    }, 60_000);

    test('the carousel holds three things as soon as there are three, whoever sells them', async () => {
        await things(await shop(), 2);
        await things(await shop({ isTesting: true }), 4);
        const { items } = await carousel(db, { category: 'RETAIL' });
        expect(items).toHaveLength(3);
        expect(new Set(items.map((i) => i.id)).size).toBe(3);
        expect(items[0].isTesting).toBeUndefined();
    });

    test('a card has everything an app needs to draw it', async () => {
        const biz = await shop({ city: 'Kumasi' });
        const item = await thing(biz, 'Ahenema', { price: '120.50', subcategory: 'SHOES', stockQty: 3 });
        await db.pictureInfo.create({ data: { url: item.imageUrls[0], width: 800, height: 1000, color: '#AABBCC' } });
        await refreshFigures(db);
        const [card] = (await feed({ nearCity: 'kumasi' })).items;
        expect(card).toEqual({
            id: item.id, businessId: biz.id, bizId: biz.bizId, businessName: biz.businessName, businessLogoUrl: null,
            businessAccentColor: null, businessCategory: 'RETAIL', item: { name: 'Ahenema' }, pricing: { amount: '120.50', currency: 'GHS' },
            subcategory: { id: 'SHOES', label: 'Shoes' }, pictures: [{ url: item.imageUrls[0], width: 800, height: 1000, color: '#AABBCC' }],
            state: { code: 'LAST_ONES', canBuy: true, left: 3, keptUntil: null, servedFrom: null, servedUntil: null },
            hasOptions: false, preparationMins: null, city: 'Kumasi', addedAt: item.createdAt.toISOString(), saved: false, nearby: true, reason: 'NEAR_YOU',
        });
    });

    // ─── the mix ─────────────────────────────────────────────────────────────

    test('one big shop does not take over, and everything is shown once', async () => {
        const big = await shop();
        const all = await things(big, 30);
        for (let i = 0; i < 6; i += 1) all.push(...await things(await shop(), 3));
        await refreshFigures(db);
        const seen = await scroll();
        expect(seen.map((i) => i.id).sort()).toEqual(all.map((t) => t.id).sort());
        const others = seen.map((i) => i.businessId !== big.id).lastIndexOf(true);
        expect(tripled(seen.slice(0, others + 1))).toBe(false);
        expect(seen.slice(0, 12).filter((i) => i.businessId === big.id).length).toBeLessThanOrEqual(4);
    }, 60_000);

    test('a shop that opened today is on the first page, beside things many people like', async () => {
        const liked = [];
        for (let i = 0; i < 12; i += 1) liked.push(...await things(await shop(), 2));
        const fans = await Promise.all([...Array(4)].map(person));
        for (const fan of fans) { await did(fan, liked, 'OPENED'); for (const item of liked.slice(0, 6)) await signals.setMark(db, fan.id, item.id, 'savedAt', true); }
        const fresh = await thing(await shop({ days: 0 }), 'First thing', { days: 0 });
        await refreshFigures(db);
        expect(ids(await feed({ limit: 12 }))).toContain(fresh.id);
    }, 60_000);

    // ─── scrolling ───────────────────────────────────────────────────────────

    test.each([[true], [false]])('nothing repeats or is skipped while the shops change under it (figures there: %s)', async (figures) => {
        const steady = [];
        for (let i = 0; i < 8; i += 1) steady.push(...await things(await shop(), 4));
        const moving = await things(await shop(), 8);
        const ama = await person();
        await did(ama, steady.slice(0, 5), 'OPENED');
        if (figures) await refreshFigures(db);
        const seen = await scroll({}, ama, async (page, all) => {
            if (page === 0) await db.businessProduct.updateMany({ where: { id: { in: moving.slice(0, 3).map((t) => t.id) } }, data: { stockQty: 0 } });
            if (page === 1) await db.businessProduct.update({ where: { id: moving[3].id }, data: { isActive: false } });
            if (page === 2) { await thing(await shop(), 'Added meanwhile', { days: 0 }); await did(ama, all, 'SEEN'); }
            if (page === 3 && figures) await refreshFigures(db);
            forget(); // as if another server answered
        });
        const got = seen.map((i) => i.id);
        expect(new Set(got).size).toBe(got.length);
        expect(got).toEqual(expect.arrayContaining(steady.map((t) => t.id)));
        expect(got).toEqual(expect.arrayContaining(moving.slice(4).map((t) => t.id)));
    }, 90_000);

    test('somebody else\'s place in a feed is refused, and so is one whose list is gone', async () => {
        const items = [...await things(await shop(), 4), ...await things(await shop(), 4)];
        const [ama, kofi] = [await person(), await person()];
        await did(ama, items.slice(0, 2), 'OPENED');
        await refreshFigures(db);
        const { nextCursor: cursor } = await feed({ limit: 2 }, ama);
        for (const other of [kofi, null]) await expect(feed({ limit: 2, cursor }, other)).rejects.toMatchObject({ field: 'cursor' });
        expect((await feed({ limit: 2, cursor }, ama)).items).toHaveLength(2);
        await db.browseSession.deleteMany({}); forget();
        await expect(feed({ limit: 2, cursor }, ama)).rejects.toMatchObject({ field: 'cursor' });
    });

    // ─── whose feed ──────────────────────────────────────────────────────────

    test('what somebody opens and follows comes first for them, and for nobody else', async () => {
        const plain = [];
        const shoes = [];
        for (let i = 0; i < 10; i += 1) {
            const biz = await shop();
            plain.push(...await things(biz, 3, { subcategory: 'BUILDING' }));
            shoes.push(await thing(biz, 'Sandals', { subcategory: 'SHOES' }));
        }
        const followed = await shop();
        const theirs = await thing(followed, 'From a shop I follow', { subcategory: 'BUILDING' });
        const ama = await person();
        await did(ama, shoes.slice(0, 4), 'OPENED');
        await signals.setMark(db, ama.id, shoes[4].id, 'savedAt', true);
        await db.businessFollower.create({ data: { businessProfileId: followed.id, customerId: ama.id } });
        await refreshFigures(db);
        const top = (await feed({ limit: 8 }, ama)).items;
        expect(top.filter((i) => i.subcategory.id === 'SHOES').length).toBeGreaterThanOrEqual(5);
        expect(top.find((i) => i.id === theirs.id)).toMatchObject({ reason: 'SHOP_YOU_FOLLOW' });
        const saved = (await scroll({}, ama)).find((i) => i.id === shoes[4].id);
        expect(saved.saved).toBe(true);
        const everybody = (await feed({ limit: 8 })).items;
        expect(everybody.every((i) => i.saved === false && i.reason !== 'SHOP_YOU_FOLLOW' && i.reason !== 'LIKE_WHAT_YOU_VIEWED')).toBe(true);
    }, 60_000);

    test('what they hid and shops they want less of stay away, also from the shared feed', async () => {
        const [a, b, c] = [await shop(), await shop(), await shop()];
        const [hidden, kept] = await things(a, 2);
        const unwanted = await thing(b);
        const other = await thing(c);
        await refreshFigures(db);
        const ama = await person();
        const shown = async () => ids(await feed({}, ama)).sort();
        expect(await shown()).toEqual([hidden, kept, unwanted, other].map((t) => t.id).sort());
        await signals.setMark(db, ama.id, hidden.id, 'hiddenAt', true);
        await db.businessRecommendationFeedback.create({ data: { userId: ama.id, businessProfileId: b.id, feedbackType: 'SHOW_LESS' } });
        expect(await shown()).toEqual([kept.id, other.id].sort());
        await privacy.saveChoices(db, ama.id, { personalFeed: false });
        expect(await shown()).toEqual([kept.id, other.id].sort());
        expect((await similarTo(db, kept.id, {}, { viewerId: ama.id })).items.map((i) => i.id)).not.toContain(hidden.id);
    });

    test('signed out, brand new, or "Picks for you" off: the same shared list, kept once and tied to nobody', async () => {
        for (let i = 0; i < 4; i += 1) await things(await shop(), 2);
        await refreshFigures(db);
        const [ama, kofi] = [await person(), await person()];
        const some = await db.businessProduct.findMany({ where: { businessProfile: { businessName: { startsWith: MARK } } }, take: 3 });
        await did(kofi, some, 'OPENED');
        await feed({}, kofi);
        expect(await db.browseSession.count({ where: { userId: kofi.id } })).toBe(1);
        await privacy.saveChoices(db, kofi.id, { personalFeed: false });
        expect(await db.browseSession.count({ where: { userId: kofi.id } })).toBe(0);
        const nobody = ids(await feed());
        expect(nobody).toHaveLength(8);
        expect(ids(await feed({}, ama))).toEqual(nobody);
        expect(ids(await feed({}, kofi))).toEqual(nobody);
        expect(await db.browseSession.findMany({ select: { userId: true } })).toEqual([{ userId: null }]);
    });

    test('a few lists are kept for one person, and old ones are deleted', async () => {
        const items = await things(await shop(), 3);
        const ama = await person();
        await did(ama, items, 'OPENED');
        await refreshFigures(db);
        for (let i = 0; i < 6; i += 1) await feed({}, ama);
        expect(await db.browseSession.count({ where: { userId: ama.id } })).toBe(4);
        await lists.deleteOld(db, new Date(Date.now() + 2 * DAY));
        expect(await db.browseSession.count({ where: { userId: ama.id } })).toBe(0);
    });

    test('every thing in a list says why it is there', async () => {
        const item = await thing(await shop(), 'Sandals', { subcategory: 'SHOES' });
        await thing(await shop(), 'Cement', { subcategory: 'BUILDING' });
        const ama = await person();
        await buy(ama, item);
        await refreshFigures(db);
        await feed({}, ama);
        const { id } = await db.browseSession.findFirst({ where: { userId: ama.id } });
        const why = await lists.explain(db, id, item.id);
        expect(why).toMatchObject({ version: 1, of: 2 });
        expect(why.parts.taste.value).toBeGreaterThan(0.5);
        expect(why.parts.had.added).toBeLessThan(0);
        expect(Object.values(why.parts).reduce((sum, p) => sum + p.added, 0)).toBeCloseTo(why.score, 1);
        expect(await lists.explain(db, id, 'nothing')).toBeNull();
    });

    // ─── the figures ─────────────────────────────────────────────────────────

    test('a thing listed without any picture does not stop the figures of everything else', async () => {
        const biz = await shop();
        const [pictured, plain, empty] = [await thing(biz), await thing(biz, 'Plain', { imageUrls: undefined }), await thing(biz, 'Empty', { imageUrls: [] })];
        await refreshFigures(db);
        const has = async (t) => (await db.itemFigures.findUnique({ where: { productId: t.id } })).hasPicture;
        expect([await has(pictured), await has(plain), await has(empty)]).toEqual([true, false, false]);
    });

    test('people count once, the shop\'s own people and those who said no do not, and unchanged rows are not written', async () => {
        const biz = await shop();
        const [item, quiet] = await things(biz, 2);
        const [ama, kofi, off] = [await person(), await person(), await person()];
        for (let i = 0; i < 3; i += 1) await did(ama, [item], 'OPENED');
        await did(ama, [item, quiet], 'SEEN');
        await buy(kofi, item); await buy(kofi, item, 3);
        await buy(off, item);
        await db.privacyChoice.create({ data: { userId: off.id, personalFeed: false } });
        await signals.recordBatch(db, biz.userId, { batchId: 'own', events: [{ itemId: quiet.id, kind: 'OPENED' }] });
        await refreshFigures(db);
        const at = (t) => db.itemFigures.findUnique({ where: { productId: t.id } });
        const first = await at(item);
        expect(first).toMatchObject({ seenBy: 1, openedBy: 1, savedBy: 0, boughtBy: 1, category: 'RETAIL', hasPicture: true });
        expect(await at(quiet)).toMatchObject({ seenBy: 1, openedBy: 0 });
        expect(first.popularity).toBeGreaterThan((await at(quiet)).popularity);
        await refreshFigures(db, new Date(Date.now() + 60_000));
        expect((await at(item)).updatedAt).toEqual(first.updatedAt);
        await db.businessProduct.update({ where: { id: quiet.id }, data: { isActive: false } });
        await refreshFigures(db);
        expect(await at(quiet)).toBeNull();
    });

    test('two things are a pair only when two people had both', async () => {
        const [a, b, c] = await things(await shop(), 3);
        const [ama, kofi] = [await person(), await person()];
        for (const item of [a, b, c]) await buy(ama, item);
        await buy(kofi, a);
        await signals.setMark(db, kofi.id, b.id, 'savedAt', true);
        await refreshPairs(db);
        const pairs = await db.itemPair.findMany({ where: { productId: { in: [a.id, b.id, c.id] } } });
        expect(pairs.map((p) => [p.productId, p.otherId]).sort()).toEqual([[a.id, b.id], [b.id, a.id]].sort());
    });

    // ─── beside the feed ─────────────────────────────────────────────────────

    test('the carousel: real things with a picture that can be ordered now, one a shop, featured shops first', async () => {
        for (let i = 0; i < 4; i += 1) await things(await shop(), 3);
        const featured = await shop({ isFeatured: true });
        await things(featured, 2);
        const over = await shop({ isFeatured: true, featuredUntil: new Date(Date.now() - DAY) });
        await thing(over, 'No longer featured');
        await thing(await shop(), 'No picture', { imageUrls: [] });
        const plain = await carousel(db, { category: 'RETAIL' });
        expect(plain.items.length).toBeGreaterThanOrEqual(3); // from the general order: no figures yet
        await refreshFigures(db);
        forget();
        const { items } = await carousel(db, { category: 'RETAIL', limit: '10' });
        expect(items[0].businessId).toBe(featured.id);
        expect(new Set(items.map((i) => i.businessId)).size).toBe(items.length);
        expect(items).toHaveLength(6);
        expect(items.every((i) => i.state.canBuy && i.pictures.length > 0)).toBe(true);
        await expect(carousel(db, { category: 'HOSPITALITY' })).rejects.toMatchObject({ field: 'category' });
        expect((await carousel(db, { category: 'FOOD_BEVERAGE' })).items).toEqual([]);
    }, 60_000);

    test('the carousel begins with what the most people bought, and says so', async () => {
        const people = await Promise.all([person(), person(), person(), person()]);
        const [well, best, few, old] = await Promise.all([1, 2, 3, 4].map(async (i) => thing(await shop(), `Shop ${i}`)));
        await things(await shop({ isFeatured: true }), 1);
        for (const who of people.slice(0, 3)) await buy(who, well);
        for (const who of people) await buy(who, best);
        for (let i = 0; i < 4; i += 1) await buy(people[0], few); // one person, four times
        for (const who of people) await buy(who, old, 45);
        await refreshFigures(db);
        const { items } = await carousel(db, { category: 'RETAIL' });
        expect(items.slice(0, 2).map((i) => [i.id, i.reason])).toEqual([[best.id, 'BOUGHT_MOST'], [well.id, 'BOUGHT_MOST']]);
        expect(items.slice(2).some((i) => i.reason === 'BOUGHT_MOST')).toBe(false);
    }, 60_000);

    test('banners: several shops together for one true reason, nothing shown twice, none without enough', async () => {
        const banners = async (viewer) => (await feedBanners(db, { category: 'RETAIL' }, { viewerId: viewer?.id ?? null })).banners
            .filter((x) => x.kind !== 'SHOP');
        const [a, b, c] = [await shop(), await shop(), await shop()];
        const dear = { price: '500.00' };
        const most = [await thing(a, 'Most a', dear), await thing(b, 'Most b', dear), await thing(c, 'Most c', dear)];
        const alone = await things(a, 5, { days: 1, ...dear }); // new, but all of one shop
        const people = await Promise.all([person(), person(), person()]);
        for (const who of people) for (const item of most) await buy(who, item);
        await refreshFigures(db);
        const [first, ...none] = await banners();
        expect([first.kind, first.items.map((i) => i.id).sort(), none]).toEqual(['BOUGHT_MOST', most.map((i) => i.id).sort(), []]);
        expect(alone.some((x) => first.items.some((i) => i.id === x.id))).toBe(false);

        const cheap = [...await things(a, 4, { price: '100.00' }), await thing(b, 'Cheap', { price: '60.00' }), await thing(c, 'Sold out', { price: '60.00', stockQty: 0 })];
        await thing(b, 'New', { days: 2, ...dear });
        await refreshFigures(db);
        forget();
        const all = await banners();
        expect(all.map((x) => x.kind)).toEqual(['BOUGHT_MOST', 'LOW_PRICE', 'NEW']);
        const low = all[1];
        expect(low.upTo).toEqual({ amount: '100.00', currency: 'GHS' });
        expect(low.items).toHaveLength(3); // two of one shop at most, and nothing sold out
        expect(low.items.every((i) => cheap.some((x) => x.id === i.id))).toBe(true);
        const shown = all.flatMap((x) => x.items.map((i) => i.id));
        expect(new Set(shown).size).toBe(shown.length);

        await signals.setMark(db, people[0].id, most[0].id, 'hiddenAt', true);
        expect((await banners(people[0])).map((x) => x.kind)).not.toContain('BOUGHT_MOST');
        await expect(feedBanners(db, { category: 'HOSPITALITY' })).rejects.toMatchObject({ field: 'category' });
        expect(await feedBanners(db, { category: 'FOOD_BEVERAGE' })).toEqual({ banners: [] });
    }, 60_000);

    test('banners of one shop: three things or more, no shop twice, in turn with the others, and none sold out', async () => {
        const all = async () => (await feedBanners(db, { category: 'RETAIL' })).banners;
        const [a, b, c, d, small] = await Promise.all(Array.from({ length: 5 }, () => shop()));
        for (const biz of [a, b, c, d]) await things(biz, 4, { price: '500.00' });
        const out = await things(small, 3, { price: '500.00' });
        await refreshFigures(db);
        let shown = await all();
        expect(shown.map((x) => x.kind)).toEqual(['SHOP', 'SHOP', 'SHOP']);
        for (const x of shown) {
            expect(new Set(x.items.map((i) => i.businessId)).size).toBe(1);
            expect(x.items.length).toBeGreaterThanOrEqual(3);
        }
        expect(new Set(shown.map((x) => x.items[0].businessId)).size).toBe(3);

        await db.businessProduct.update({ where: { id: out[0].id }, data: { stockQty: 0 } }); // two left: too few
        await db.businessProfile.updateMany({ where: { id: { in: [b.id, c.id, d.id] } }, data: { isPausedByOwner: true } });
        const people = await Promise.all([person(), person(), person()]);
        const liked = [...await things(await shop(), 1, { price: '500.00' }), ...await things(await shop(), 2, { price: '500.00' })];
        for (const who of people) for (const item of liked) await buy(who, item);
        await refreshFigures(db);
        forget();
        shown = await all();
        expect(shown.map((x) => [x.kind, x.kind === 'SHOP' ? x.items[0].businessId : null])).toEqual([['BOUGHT_MOST', null], ['SHOP', a.id]]);
    }, 60_000);

    test('more like this: the same kind, other shops first, near in price, never itself', async () => {
        const own = await shop();
        const source = await thing(own, 'Leather sandals brown', { subcategory: 'SHOES', price: '100.00' });
        const sister = await thing(own, 'Leather sandals black', { subcategory: 'SHOES', price: '100.00' });
        const near = await thing(await shop(), 'Leather sandals', { subcategory: 'SHOES', price: '110.00' });
        const far = await thing(await shop(), 'Running shoes', { subcategory: 'SHOES', price: '900.00' });
        await thing(await shop(), 'Leather bag', { subcategory: 'BAGS', price: '100.00' });
        await thing(await shop(), 'Leather sandals sold out', { subcategory: 'SHOES', stockQty: 0 });
        expect((await similarTo(db, source.id)).items.map((i) => i.id)).toEqual([near.id, far.id, sister.id]);
        expect(await similarTo(db, 'nothing')).toBeNull();
    });

    test('saved things: last first, also what is sold out, in pages', async () => {
        const items = await things(await shop(), 3);
        const ama = await person();
        for (const item of items) { await signals.setMark(db, ama.id, item.id, 'savedAt', true); await new Promise((r) => { setTimeout(r, 5); }); }
        await db.businessProduct.update({ where: { id: items[1].id }, data: { stockQty: 0 } });
        const first = await savedItems(db, ama.id, { limit: '2' });
        expect(first.items.map((i) => [i.id, i.saved, i.state.code])).toEqual([[items[2].id, true, 'CAN_BUY'], [items[1].id, true, 'SOLD_OUT']]);
        const rest = await savedItems(db, ama.id, { limit: '2', cursor: first.nextCursor });
        expect([rest.items.map((i) => i.id), rest.nextCursor]).toEqual([[items[0].id], null]);
        await expect(savedItems(db, ama.id, { cursor: 'x' })).rejects.toMatchObject({ field: 'cursor' });
    });

    test('the state of one thing, and nothing else when it is unknown', async () => {
        const item = await thing(await shop(), 'Beads', { price: '45.00', stockQty: 1 });
        expect(await stateNow(db, item.id)).toEqual({
            id: item.id, pricing: { amount: '45.00', currency: 'GHS' },
            state: { code: 'LAST_ONES', canBuy: true, left: 1, keptUntil: null, servedFrom: null, servedUntil: null },
        });
        await db.businessProduct.update({ where: { id: item.id }, data: { isActive: false } });
        expect((await stateNow(db, item.id)).state).toMatchObject({ code: 'NOT_FOR_SALE', canBuy: false });
        expect(await stateNow(db, 'nothing')).toBeNull();
    });
});
