// =============================================================================
// hasMore is true only when another page really follows.
//
// utils/pagination's buildPageEnvelope said hasMore whenever a page was full
// (rows.length === limit), so a page that held exactly the last rows offered
// a next, empty page: the KYC queue with one applicant at limit 1 said
// hasMore. The list endpoints now fetch one row beyond the page (probeTake)
// and the envelope reads the answer from it (splitProbe); a known total also
// settles it in offset mode. The envelope's fields are unchanged.
// =============================================================================

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { buildPageEnvelope, probeTake, splitProbe } = require('../utils/pagination');

// A table of rows that honours take, skip and cursor as Prisma does.
const tableOf = (rows) => ({
    findMany: jest.fn(async ({ take, skip = 0, cursor } = {}) => {
        let start = 0;
        if (cursor) start = rows.findIndex((r) => r.id === cursor.id);
        return rows.slice(start + skip, start + skip + take);
    }),
    count: jest.fn(async () => rows.length),
});
const resOf = () => ({ statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } });

describe('the envelope', () => {
    test('the last page is not followed by another', () => {
        const fetched = [{ id: 1 }];
        const { rows, more } = splitProbe(fetched, 1);
        expect(rows).toEqual([{ id: 1 }]);
        expect(buildPageEnvelope(rows, 1, 'cursor', 1, undefined, { more })).toEqual({ nextCursor: null, hasMore: false, limit: 1 });
    });

    test('a page with one more behind it says so, and points at its own last row', () => {
        const { rows, more } = splitProbe([{ id: 1 }, { id: 2 }], 1);
        expect(rows).toEqual([{ id: 1 }]);
        expect(buildPageEnvelope(rows, 1, 'cursor', 1, undefined, { more })).toEqual({ nextCursor: 1, hasMore: true, limit: 1 });
    });

    test('in offset mode a known total settles it, with the same fields', () => {
        expect(buildPageEnvelope([{ id: 1 }], 1, 'offset', 1, 1)).toEqual({ nextCursor: null, hasMore: false, limit: 1, page: 1, total: 1 });
        expect(buildPageEnvelope([{ id: 1 }], 1, 'offset', 1, 2)).toEqual({ nextCursor: 1, hasMore: true, limit: 1, page: 1, total: 2 });
        expect(buildPageEnvelope([{ id: 3 }], 1, 'offset', 3, 3)).toEqual({ nextCursor: null, hasMore: false, limit: 1, page: 3, total: 3 });
    });

    test('rows still holding the probe row count as more', () => {
        expect(buildPageEnvelope([{ id: 1 }, { id: 2 }], 1, 'cursor').hasMore).toBe(true);
        expect(probeTake(20)).toBe(21);
    });
});

describe('GET /api/admin/kyc (pending KYC queue)', () => {
    const { getPendingKyc } = require('../controllers/adminController');
    const call = async (rows, query) => {
        const prisma = { user: tableOf(rows) };
        const res = resOf();
        await getPendingKyc({ app: { get: () => prisma }, query: { ...query } }, res);
        return { res, prisma };
    };

    test('one applicant at limit 1: one page, no next', async () => {
        const { res } = await call([{ id: 5, idNumber: null }], { limit: '1' });
        expect(res.body.applications).toHaveLength(1);
        expect(res.body.pagination).toEqual({ nextCursor: null, hasMore: false, limit: 1, page: 1, total: 1 });
    });

    test('two applicants at limit 1: one shown, the next page offered', async () => {
        const { res } = await call([{ id: 5, idNumber: null }, { id: 4, idNumber: null }], { limit: '1' });
        expect(res.body.applications.map((a) => a.id)).toEqual([5]);
        expect(res.body.pagination).toEqual(expect.objectContaining({ hasMore: true, nextCursor: 5 }));
    });

    test('the second page, by cursor, is the last', async () => {
        const { res } = await call([{ id: 5, idNumber: null }, { id: 4, idNumber: null }], { limit: '1', cursor: '5' });
        expect(res.body.applications.map((a) => a.id)).toEqual([4]);
        expect(res.body.pagination).toEqual({ nextCursor: null, hasMore: false, limit: 1 });
    });
});

describe('GET /api/trades/history (cursor mode, no total)', () => {
    const { getTradeHistory } = require('../controllers/tradeController');
    test('a full last page says no more', async () => {
        const prisma = { trade: tableOf([{ id: 9 }, { id: 8 }]) };
        const res = resOf();
        await getTradeHistory({ app: { get: () => prisma }, user: { id: 1 }, query: { limit: '2' } }, res);
        expect(res.body.history.map((t) => t.id)).toEqual([9, 8]);
        expect(res.body).toEqual(expect.objectContaining({ hasMore: false, nextCursor: null, limit: 2 }));
    });

    // ?page= was read but not skipped: page 2 answered page 1 again.
    test('?page=2 is the second page, not the first again', async () => {
        const prisma = { trade: tableOf([{ id: 9 }, { id: 8 }, { id: 7 }, { id: 6 }, { id: 5 }]) };
        const pageOf = async (page) => {
            const res = resOf();
            await getTradeHistory({ app: { get: () => prisma }, user: { id: 1 }, query: { limit: '2', page: String(page) } }, res);
            return res.body;
        };
        const [one, two, three] = [await pageOf(1), await pageOf(2), await pageOf(3)];
        expect(one.history.map((t) => t.id)).toEqual([9, 8]);
        expect(two.history.map((t) => t.id)).toEqual([7, 6]);
        expect(three.history.map((t) => t.id)).toEqual([5]);
        expect([one.hasMore, two.hasMore, three.hasMore]).toEqual([true, true, false]);
        expect([one.page, two.page, three.page]).toEqual([1, 2, 3]);
    });
});

describe('notifications', () => {
    const NotificationService = require('../services/notificationService');
    test('a full last page says no more, in both modes', async () => {
        const svc = Object.create(NotificationService.prototype);
        svc.prisma = { notification: tableOf([{ id: 'n2' }, { id: 'n1' }]) };
        const offset = await svc.getNotifications(1, { limit: 2, page: 1 });
        expect(offset.notifications).toHaveLength(2);
        expect(offset.hasMore).toBe(false);
        const first = await svc.getNotifications(1, { limit: 1, page: 1 });
        expect(first.notifications.map((n) => n.id)).toEqual(['n2']);
        expect(first.hasMore).toBe(true);
        const next = await svc.getNotifications(1, { limit: 1, cursor: 'n2' });
        expect(next.notifications.map((n) => n.id)).toEqual(['n1']);
        expect(next.hasMore).toBe(false);
    });
});
