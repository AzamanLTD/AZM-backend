'use strict';
// =============================================================================
// What a person did with things for sale, on real PostgreSQL through the real
// routes: a batch counts once however often it is sent, saving twice is saving
// once, "Picks for you" off stores nothing and forgets what was there, and the
// rows go with the account and are in the person's data file.
// =============================================================================

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const express = require('express');
const jwt = require('jsonwebtoken');
const request = require('supertest');
const { PrismaClient } = require('@prisma/client');
const logger = require('../src/config/logger');
const privacy = require('../services/privacyChoices');
const { tidy, _internal: { tally } } = require('../services/marketplace/itemSignals');
const { STATEMENTS } = require('../services/accountDeletion/erasurePlan');
const { writeDataFile } = require('../services/dataExport/dataFile');

describe('reading a batch', () => {
    test('a thing is seen once a batch, and one kind counts five times at most', () => {
        const events = [...Array(9)].flatMap(() => [{ itemId: 'a', kind: 'SEEN' }, { itemId: 'a', kind: 'OPENED' }]);
        expect(tally([...events, { itemId: 'b', kind: 'ASKED' }])).toEqual([{ id: 'a', seen: 1, opened: 5, asked: 0 }, { id: 'b', seen: 0, opened: 0, asked: 1 }]);
    });

    test.each([
        ['none', []], ['no list', 'x'], ['too many', Array(101).fill({ itemId: 'a', kind: 'SEEN' })], ['an unknown kind', [{ itemId: 'a', kind: 'constructor' }]],
        ['a purchase', [{ itemId: 'a', kind: 'BOUGHT' }]], ['no id', [{ kind: 'SEEN' }]], ['an id that is not one', [{ itemId: "a'; --", kind: 'SEEN' }]], ['nothing in it', [null]],
    ])('%s is refused', (_name, events) => {
        expect(() => tally(events)).toThrow(expect.objectContaining({ status: 400 }));
    });
});

const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const MARK = 'SignalT';

run('signals (real PostgreSQL)', () => {
    let db;
    let app;
    let ama;
    let things;
    let n = 0;
    const before = process.env.AZM_MARKETPLACE_DISCOVERY_ENABLED;
    const next = () => { n += 1; return `${Date.now()}${n}`; };

    async function clean() {
        await db.businessProduct.deleteMany({ where: { businessProfile: { businessName: { startsWith: MARK } } } });
        await db.businessProfile.deleteMany({ where: { businessName: { startsWith: MARK } } });
        await db.user.deleteMany({ where: { username: { startsWith: MARK } } });
    }
    const person = () => { const id = next(); return db.user.create({ data: { username: `${MARK}${id}`, email: `${id}@t.test`, password: 'x' } }); };
    beforeAll(async () => {
        db = new PrismaClient();
        app = express();
        app.use(express.json());
        app.set('prisma', db);
        app.use('/api/discovery', require('../routes/discoveryRoutes'));
    });
    beforeEach(async () => {
        process.env.AZM_MARKETPLACE_DISCOVERY_ENABLED = 'true';
        await clean();
        logger.info.mockClear(); logger.warn.mockClear(); logger.error.mockClear();
        ama = await person();
        const owner = await person();
        const shop = await db.businessProfile.create({ data: { userId: owner.id, businessName: `${MARK} ${next()}`, bizId: `BIZ-G${next()}`.slice(0, 20), category: 'RETAIL' } });
        things = [];
        for (const name of ['Sandals', 'Kente', 'Beads']) {
            things.push(await db.businessProduct.create({ data: { businessProfileId: shop.id, name, slug: `${MARK}-${next()}`, imageUrls: [] } }));
        }
    });
    afterAll(async () => {
        if (before === undefined) delete process.env.AZM_MARKETPLACE_DISCOVERY_ENABLED; else process.env.AZM_MARKETPLACE_DISCOVERY_ENABLED = before;
        await clean(); await db.$disconnect();
    });

    const call = (method, path, body, who = ama) => {
        const req = request(app)[method](`/api/discovery${path}`);
        if (who) req.set('Authorization', `Bearer ${jwt.sign({ id: who.id, role: 'USER', tokenVersion: 0 }, process.env.JWT_SECRET)}`);
        return req.send(body);
    };
    const send = (batchId, events, who) => call('post', '/signals', { batchId, events: events.map(([thing, kind]) => ({ itemId: thing.id ?? thing, kind })) }, who);
    const row = (thing) => db.itemInterest.findUnique({ where: { userId_productId: { userId: ama.id, productId: thing.id } } });

    test('hidden while the switch is off, and only for somebody signed in', async () => {
        expect((await send('b1', [[things[0], 'SEEN']], null)).status).toBe(401);
        delete process.env.AZM_MARKETPLACE_DISCOVERY_ENABLED;
        for (const [method, path] of [['post', '/signals'], ['put', `/items/${things[0].id}/save`], ['delete', `/items/${things[0].id}/hide`]]) {
            expect([path, (await call(method, path, {})).status]).toEqual([path, 404]);
        }
        expect(await db.itemInterest.count({ where: { userId: ama.id } })).toBe(0);
    });

    test('a batch sent again after a lost answer is not counted again', async () => {
        const events = [[things[0], 'SEEN'], [things[0], 'OPENED'], [things[1], 'SEEN'], ['no-such-thing', 'SEEN']];
        const first = await send('b1', events);
        expect([first.status, first.body]).toEqual([200, { success: true, counted: 2, personal: true }]);
        const answers = await Promise.all([send('b1', events), send('b1', events)]);
        expect(answers.map((a) => a.body.counted)).toEqual([0, 0]);
        expect(await row(things[0])).toMatchObject({ seenCount: 1, openedCount: 1, askedCount: 0, lastAskedAt: null });
        await send('b2', [[things[0], 'SEEN'], [things[0], 'ASKED']]);
        expect(await row(things[0])).toMatchObject({ seenCount: 2, openedCount: 1, askedCount: 1 });
    });

    test('two batches at once, with the same things in another order, both count', async () => {
        const all = things.map((t) => [t, 'SEEN']);
        const answers = await Promise.all([...Array(8)].map((_, i) => send(`p${i}`, i % 2 ? all : [...all].reverse())));
        expect(answers.map((a) => a.status)).toEqual(Array(8).fill(200));
        expect((await row(things[1])).seenCount).toBe(8);
    });

    test('a wrong batch says what is wrong and stores nothing', async () => {
        const res = await send('b 1!', [[things[0], 'SEEN']]);
        expect([res.status, res.body.code]).toEqual([400, 'BAD_BATCH']);
        expect((await send('b1', [[things[0], 'LIKED']])).body.code).toBe('BAD_EVENT');
        expect(await db.itemSignalBatch.count({ where: { userId: ama.id } })).toBe(0);
    });

    test('saving twice is saving once, taking it back is too, and an unknown thing is 404', async () => {
        const path = `/items/${things[0].id}/save`;
        const first = await call('put', path);
        expect(first.body).toEqual({ success: true, id: things[0].id, savedAt: expect.any(String) });
        expect((await call('put', path)).body.savedAt).toBe(first.body.savedAt);
        expect((await call('delete', path)).body.savedAt).toBeNull();
        expect((await call('delete', path)).status).toBe(200);
        expect((await call('put', '/items/nothing-here/save')).body.code).toBe('ITEM_NOT_FOUND');
        await db.businessProduct.update({ where: { id: things[1].id }, data: { isActive: false } });
        expect((await call('put', `/items/${things[1].id}/hide`)).status).toBe(404);
    });

    test('"Picks for you" off: nothing is counted, what was is forgotten, and what they saved or hid stays', async () => {
        await send('b1', things.map((t) => [t, 'OPENED']));
        await call('put', `/items/${things[0].id}/save`);
        await call('put', `/items/${things[1].id}/hide`);
        await privacy.saveChoices(db, ama.id, { personalFeed: false });
        expect(await db.itemInterest.findMany({ where: { userId: ama.id }, select: { openedCount: true, lastOpenedAt: true } }))
            .toEqual([{ openedCount: 0, lastOpenedAt: null }, { openedCount: 0, lastOpenedAt: null }]);
        expect((await row(things[0])).savedAt).toBeInstanceOf(Date);
        expect((await row(things[1])).hiddenAt).toBeInstanceOf(Date);
        expect(await db.itemSignalBatch.count({ where: { userId: ama.id } })).toBe(0);
        expect((await send('b2', [[things[2], 'SEEN']])).body).toEqual({ success: true, counted: 0, personal: false });
        expect(await row(things[2])).toBeNull();
    });

    test('the daily tidying forgets what is old and what a failed switch-off left', async () => {
        await send('b1', things.map((t) => [t, 'SEEN']));
        await call('put', `/items/${things[0].id}/save`);
        await db.itemInterest.updateMany({ where: { userId: ama.id, productId: { in: [things[0].id, things[1].id] } }, data: { updatedAt: new Date('2026-01-01') } });
        await tidy(db);
        expect((await db.itemInterest.findMany({ where: { userId: ama.id } })).map((r) => r.productId).sort()).toEqual([things[0].id, things[2].id].sort());
        // As if the server had stopped between saving the choice and forgetting.
        await db.privacyChoice.create({ data: { userId: ama.id, personalFeed: false } });
        await tidy(db);
        expect((await db.itemInterest.findMany({ where: { userId: ama.id } })).map((r) => [r.productId, r.seenCount])).toEqual([[things[0].id, 0]]);
    });

    test('is in the data file, is erased with the account, and is in no log', async () => {
        await send('b1', [[things[0], 'OPENED']]);
        let text = '';
        await writeDataFile(db, ama.id, { username: ama.username }, new Date(), async (t) => { text += t; });
        expect(JSON.parse(text).itemsYouLookedAt).toEqual([expect.objectContaining({ openedCount: 1, product: expect.objectContaining({ name: 'Sandals' }) })]);
        for (const model of ['itemInterest', 'itemSignalBatch']) {
            const [statement] = STATEMENTS.filter((s) => s.model === model);
            await db[model].deleteMany({ where: statement.where(ama.id) });
            expect(await db[model].count({ where: { userId: ama.id } })).toBe(0);
        }
        expect([logger.info, logger.warn, logger.error].flatMap((l) => l.mock.calls)).toEqual([]);
    });
});
