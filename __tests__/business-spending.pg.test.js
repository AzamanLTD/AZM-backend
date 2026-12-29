/**
 * What a business spent, on real PostgreSQL through the real router: writing
 * an expense down once, the photograph of its paper, taking it back, one month
 * in three figures, and who may do which.
 */
const sharp = require('sharp');
const { peopleWorld } = require('./helpers/peopleWorld');
const spending = require('../services/businessOS/spendingService');

const url = process.env.TEST_DATABASE_URL;
if (!url) console.warn('[business-spending] TEST_DATABASE_URL not set — skipping.');
const run = url ? describe : describe.skip;

run('what a business spent (real PostgreSQL)', () => {
    const w = peopleWorld('spending');
    beforeAll(() => {
        // The photographs are sealed with it.
        process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || 'ab'.repeat(32);
        w.start();
    });
    beforeEach(w.clean);
    afterAll(w.stop);

    let made = 0;
    const localId = () => `try-${Date.now()}-${made += 1}`;
    const write = (who, body = {}) => w.call(who, 'post', '/finance/spending', { amountGhs: '45.50', kind: 'TRANSPORT', localId: localId(), ...body });
    const list = async (who, query = '') => (await w.call(who, 'get', `/finance/spending${query}`)).body;
    const entries = (biz) => w.db.businessLedgerEntry.findMany({ where: { businessProfileId: biz.id }, orderBy: { createdAt: 'asc' } });
    const today = () => new Date().toISOString().slice(0, 10);

    test('an expense is one ordinary entry in the books, in cedis, with the name of who wrote it', async () => {
        const { owner, biz } = await w.business();
        const manager = await w.staff(biz, 'MANAGER');
        const res = await write(manager, { note: '  Taxi to the market ' });
        expect(res.status).toBe(201);
        expect(res.body.expense).toMatchObject({
            name: 'Transport and fuel', note: 'Taxi to the market', amountGhs: '45.50', byHand: true,
            by: manager.user.username, hasPhoto: false, takenBack: false,
        });
        const [entry] = await entries(biz);
        expect(entry).toMatchObject({ type: 'EXPENSE', category: 'Transport and fuel', currency: 'GHS', amount: null, sourceType: 'MANUAL', sourceId: null });
        expect(entry.amountGhs.toFixed(2)).toBe('-45.50');
        const seen = await list(owner);
        expect(seen.spending).toEqual([res.body.expense]);
        expect(seen.more).toBe(false);
        expect(seen.kinds.map((k) => k.key)).toEqual(['GOODS', 'TRANSPORT', 'LIGHT_WATER', 'RENT', 'REPAIRS', 'WAGES', 'TAX', 'OTHER']);
        const [record] = await w.recordsOf(biz, 'EXPENSE_WRITTEN');
        expect(record.metadata).toMatchObject({ amountGhs: '45.50', kind: 'Transport and fuel', _bizAudit: true });
    });

    test('the same try twice, one after the other or at once, is one expense', async () => {
        const { owner, biz } = await w.business();
        const id = localId();
        const first = await write(owner, { localId: id });
        const again = await write(owner, { localId: id });
        expect([first.status, again.status]).toEqual([201, 200]);
        expect(again.body.expense.id).toBe(first.body.expense.id);
        const other = localId();
        const both = await Promise.all([1, 2, 3].map(() => write(owner, { localId: other })));
        expect(new Set(both.map((r) => r.body.expense.id)).size).toBe(1);
        expect(await entries(biz)).toHaveLength(2);
        expect(await w.recordsOf(biz, 'EXPENSE_WRITTEN')).toHaveLength(2);
    });

    test('the same id in another business is that business\'s own expense', async () => {
        const one = await w.business();
        const two = await w.business();
        const id = localId();
        const a = await write(one.owner, { localId: id });
        const b = await write(two.owner, { localId: id });
        expect([a.status, b.status]).toEqual([201, 201]);
        expect(await entries(two.biz)).toHaveLength(1);
    });

    test('what cannot be right is refused in words, and nothing is written', async () => {
        const { owner, biz } = await w.business();
        const tomorrow = new Date(Date.now() + 864e5).toISOString().slice(0, 10);
        for (const [body, code] of [
            [{ amountGhs: '0' }, 'INVALID_AMOUNT'],
            [{ amountGhs: '-5' }, 'INVALID_AMOUNT'],
            [{ amountGhs: '5.555' }, 'INVALID_AMOUNT'],
            [{ amountGhs: undefined }, 'INVALID_AMOUNT'],
            [{ kind: 'INCOME' }, 'KIND_INVALID'],
            [{ kind: 'OTHER' }, 'NOTE_REQUIRED'],
            [{ note: 'x'.repeat(201) }, 'NOTE_INVALID'],
            [{ note: { a: 1 } }, 'NOTE_INVALID'],
            [{ localId: 'a' }, 'LOCAL_ID_INVALID'],
            [{ date: tomorrow }, 'FUTURE_DATE'],
            [{ date: '2026-02-31' }, 'INVALID_DATE'],
        ]) {
            const res = await write(owner, body);
            expect([res.status, res.body.code]).toEqual([400, code]);
        }
        expect(await entries(biz)).toHaveLength(0);
    });

    test('the photo is sealed, and only the business opens it', async () => {
        const { owner, biz } = await w.business();
        const other = await w.business();
        const waiter = await w.staff(biz, 'WAITER');
        const { body: { expense } } = await write(owner);
        const path = `/finance/spending/${expense.id}/photo`;
        const none = await w.call(owner, 'get', path);
        expect([none.status, none.body.code]).toEqual([404, 'NO_PHOTO']);
        const picture = await sharp({ create: { width: 20, height: 20, channels: 3, background: '#c00' } }).jpeg().toBuffer();
        const send = (who, bytes) => w.call(who, 'post', path).attach('photo', bytes, { filename: 'p.jpg', contentType: 'image/jpeg' });
        expect((await send(owner, picture)).body).toEqual({ success: true, id: expense.id, hasPhoto: true });
        const row = await w.db.businessExpenseNote.findUnique({ where: { entryId: expense.id } });
        expect(row.sealedImage).not.toContain(picture.toString('base64').slice(0, 40));
        const open = await w.call(owner, 'get', path);
        expect(open.body.mime).toBe('image/jpeg');
        expect(Buffer.from(open.body.image, 'base64').subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));
        expect(open.headers['cache-control']).toBe('private, no-store');
        const seen = await list(owner);
        expect(seen.spending[0].hasPhoto).toBe(true);
        expect(JSON.stringify(seen)).not.toContain('sealedImage');
        expect((await w.call(waiter, 'get', path)).status).toBe(403);
        expect((await w.call(other.owner, 'get', path)).status).toBe(404);
        expect((await send(other.owner, picture)).status).toBe(404);
        const wrong = await send(owner, Buffer.from('hello'));
        expect([wrong.status, wrong.body.code]).toEqual([400, 'INVALID_PHOTO']);
    });

    test('taken back: the books keep both, the list says so, the month is even again', async () => {
        const { owner, biz } = await w.business();
        const other = await w.business();
        const { body: { expense } } = await write(owner);
        expect((await w.call(other.owner, 'delete', `/finance/spending/${expense.id}`)).status).toBe(404);
        const [one, two] = await Promise.all([1, 2].map(() => w.call(owner, 'delete', `/finance/spending/${expense.id}`)));
        expect([one.body, two.body]).toEqual([1, 2].map(() => ({ success: true, id: expense.id, takenBack: true })));
        expect(await entries(biz)).toHaveLength(2);
        expect(await w.recordsOf(biz, 'EXPENSE_TAKEN_BACK')).toHaveLength(1);
        const { spending: rows } = await list(owner);
        expect(rows).toHaveLength(1);
        expect(rows[0].takenBack).toBe(true);
        const { body: { money } } = await w.call(owner, 'get', '/finance/month');
        expect(money).toMatchObject({ inGhs: '0.00', outGhs: '0.00', leftGhs: '0.00', spentOn: [] });
    });

    test('what Azaman wrote itself is shown but not taken back here', async () => {
        const { owner, biz } = await w.business();
        const wage = await w.db.businessLedgerEntry.create({
            data: { businessProfileId: biz.id, type: 'PAYROLL', category: 'WAGES', description: 'Wages of December', currency: 'GHS', amountGhs: '-900.00', sourceType: 'PAYROLL', sourceId: 'run-1' },
        });
        const { spending: rows } = await list(owner);
        expect(rows).toEqual([expect.objectContaining({ id: wage.id, name: 'WAGES'.charAt(0) + 'ages', byHand: false, by: null, amountGhs: '900.00' })]);
        const res = await w.call(owner, 'delete', `/finance/spending/${wage.id}`);
        expect([res.status, res.body.code]).toEqual([409, 'NOT_BY_HAND']);
        expect(await entries(biz)).toHaveLength(1);
    });

    test('who may see, and who may write', async () => {
        const { biz } = await w.business();
        const waiter = await w.staff(biz, 'WAITER');
        const looks = await w.staff(biz, 'WAITER', { permissions: ['finance.view'] });
        expect((await w.call(waiter, 'get', '/finance/month')).status).toBe(403);
        expect((await w.call(waiter, 'get', '/finance/spending')).status).toBe(403);
        expect((await write(waiter)).status).toBe(403);
        expect((await w.call(looks, 'get', '/finance/month')).status).toBe(200);
        expect((await write(looks)).status).toBe(403);
        expect(await entries(biz)).toHaveLength(0);
    });

    describe('one month', () => {
        const NOW = new Date('2026-12-25T14:20:00.000Z');
        const row = (biz, when, type, amountGhs, category = 'X', more = {}) => w.db.businessLedgerEntry.create({
            data: { businessProfileId: biz.id, type, category, description: category, currency: 'GHS', amountGhs, sourceType: 'MANUAL', createdAt: new Date(`2026-${when}:00.000Z`), ...more },
        });
        const month = (biz, more = {}) => spending.getMonth(w.db, { businessProfileId: biz.id, joinedAt: new Date('2026-06-01'), now: NOW, ...more });

        test('equal category totals keep the same order when the ledger returns reversed groups', async () => {
            const { biz } = await w.business();
            await row(biz, '12-05T12:00', 'EXPENSE', '-10.00', 'Transport and fuel');
            await row(biz, '12-06T12:00', 'RENT', '-10.00', 'Rent');
            const reversed = { businessLedgerEntry: {
                groupBy: async args => (await w.db.businessLedgerEntry.groupBy(args)).reverse(),
                count: args => w.db.businessLedgerEntry.count(args),
            } };
            const normal = await month(biz);
            const other = await spending.getMonth(reversed, { businessProfileId: biz.id, now: NOW, month: '2026-12' });
            expect(other.spentOn).toEqual(normal.spentOn);
            expect(other.spentOn.map(r => r.name)).toEqual(['Rent', 'Transport and fuel']);
        });

        test('in, out and left, beside last month up to the same moment', async () => {
            const { biz } = await w.business();
            const { biz: other } = await w.business();
            await row(biz, '12-03T10:00', 'INCOME', '1000.00');
            await row(biz, '12-04T10:00', 'INCOME', '-100.00', 'CUSTOMER_REFUND');
            await row(biz, '12-05T10:00', 'RENT', '-300.00', 'Rent');
            await row(biz, '12-06T10:00', 'EXPENSE', '-20.50', 'Transport and fuel');
            await row(biz, '12-07T10:00', 'EXPENSE', '-29.50', 'Transport and fuel');
            await row(biz, '12-08T10:00', 'INCOME', null, 'OLD', { currency: 'USDC', amount: '5' });
            // A restock and goods written down by hand are one line.
            await row(biz, '12-09T10:00', 'EXPENSE', '-40.00', 'SUPPLIES', { sourceType: 'INVENTORY_RESTOCK' });
            await row(biz, '12-09T11:00', 'SUPPLIES', '-10.00', 'Goods and supplies');
            await row(biz, '11-10T10:00', 'INCOME', '400.00');
            await row(biz, '11-25T14:19', 'RENT', '-300.00', 'Rent');
            await row(biz, '11-25T14:21', 'INCOME', '999.00');
            await row(other, '12-03T10:00', 'INCOME', '7000.00');
            expect(await month(biz)).toEqual({
                month: '2026-12', inProgress: true, asOf: NOW.toISOString(), currency: 'GHS',
                inGhs: '900.00', outGhs: '400.00', leftGhs: '500.00',
                before: { month: '2026-11', until: '2026-11-25T14:20:00.000Z', inGhs: '400.00', outGhs: '300.00', leftGhs: '100.00' },
                spentOn: [{ name: 'Rent', amountGhs: '300.00' }, { name: 'Goods and supplies', amountGhs: '50.00' }, { name: 'Transport and fuel', amountGhs: '50.00' }],
                notInCedis: 1,
            });
            // A month that is over stands beside the whole month before it.
            const over = await month(biz, { month: '2026-11' });
            expect(over).toMatchObject({ inProgress: false, inGhs: '1399.00', leftGhs: '1099.00', before: { month: '2026-10', until: '2026-11-01T00:00:00.000Z', inGhs: '0.00' } });
        });

        test('the 31st stands beside the whole of a shorter month', async () => {
            const { biz } = await w.business();
            await row(biz, '11-30T23:00', 'INCOME', '10.00');
            await row(biz, '12-01T01:00', 'INCOME', '20.00');
            const money = await month(biz, { now: new Date('2026-12-31T20:00:00.000Z') });
            expect(money.before).toMatchObject({ until: '2026-12-01T00:00:00.000Z', inGhs: '10.00' });
        });

        test('before the business joined there is nothing to measure', async () => {
            const { biz } = await w.business();
            const money = await month(biz, { joinedAt: new Date('2026-12-02') });
            expect(money).toMatchObject({ inGhs: '0.00', before: { inGhs: null, outGhs: null, leftGhs: null } });
        });

        test('a month that is no month is refused', async () => {
            const { owner } = await w.business();
            for (const [q, code] of [['2026-13', 'INVALID_MONTH'], ['x', 'INVALID_MONTH'], ['2999-01', 'FUTURE_MONTH']]) {
                const res = await w.call(owner, 'get', `/finance/month?month=${q}`);
                expect([res.status, res.body.code]).toEqual([400, code]);
            }
        });

        test('the list in pages, none twice and none left out', async () => {
            const { owner, biz } = await w.business();
            // One moment for all of them: the order must still hold.
            for (let i = 1; i <= 5; i += 1) await row(biz, '11-05T10:00', 'EXPENSE', `-${i}.00`, `Thing ${i}`);
            const names = [];
            let after = '';
            for (let page = 0; page < 3; page += 1) {
                const got = await list(owner, `?month=2026-11&limit=2${after}`);
                names.push(...got.spending.map((s) => s.name));
                expect(got.more).toBe(page < 2);
                after = `&after=${got.spending.at(-1).id}`;
            }
            expect(names.sort()).toEqual([1, 2, 3, 4, 5].map((i) => `Thing ${i}`));
            const stranger = await w.business();
            expect((await w.call(stranger.owner, 'get', `/finance/spending?month=2026-11${after}`)).status).toBe(404);
            expect((await w.call(owner, 'get', '/finance/spending?limit=1000')).body.code).toBe('INVALID_LIMIT');
        });
    });

    test('the books on the web say who wrote an expense and whether its paper is kept', async () => {
        const { owner, biz } = await w.business();
        const { expense } = (await write(owner)).body;
        await w.db.businessLedgerEntry.create({ data: { businessProfileId: biz.id, type: 'EXPENSE', category: 'Rent', description: 'Rent', currency: 'GHS', amountGhs: '-5', sourceType: 'RECURRING' } });
        const rows = async () => (await w.call(owner, 'get', '/ledger')).body.result.entries;
        const by = (all, id) => all.find((e) => e.id === id);
        const before = await rows();
        expect(before).toHaveLength(2);
        expect(by(before, expense.id)).toMatchObject({ hasPhoto: false, by: expect.any(String) });
        expect(before.find((e) => e.id !== expense.id)).toMatchObject({ hasPhoto: false, by: null });
        await w.db.businessExpenseNote.update({ where: { entryId: expense.id }, data: { sealedImage: 'sealed', photoAt: new Date() } });
        const after = by(await rows(), expense.id);
        expect(after.hasPhoto).toBe(true);
        expect(JSON.stringify(after)).not.toContain('sealed');
    });

    test('an entry by hand in the books is by hand, whatever the caller says', async () => {
        const { owner, biz } = await w.business();
        const send = (more) => w.call(owner, 'post', '/ledger', { type: 'EXPENSE', category: 'Rent', description: 'Rent', currency: 'GHS', amountGhs: '5', ...more });
        const res = await send({ sourceType: 'POS_SALE', sourceId: 's1', metadata: { paymentMethod: 'CASH' }, entryDate: today() });
        expect(res.status).toBe(201);
        const [entry] = await entries(biz);
        expect(entry).toMatchObject({ sourceType: 'MANUAL', sourceId: null, metadata: { writtenBy: owner.id } });
        expect((await send({ entryDate: 'soon' })).status).toBe(400);
        const page = await w.call(owner, 'get', '/ledger?limit=1&offset=0');
        expect(page.status).toBe(200);
        expect(page.body.result.entries).toHaveLength(1);
    });
});
