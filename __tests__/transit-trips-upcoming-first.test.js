// =============================================================================
// The business's trip list shows upcoming trips first, and pages through the
// rest.
//
// GET /api/marketplace/business/trips (marketplaceController
// listMyTransitTrips) listed every trip by departure, oldest first, and cut
// at 100: once a business had run 100 trips, none of its upcoming trips
// appeared in the portal. It now answers SCHEDULED/BOARDING trips departing
// from now on (soonest first), then every other trip (most recent first);
// ?status= narrows both; ?limit= and ?cursor= page through, with hasMore and
// nextCursor beside `trips` (which the portal reads, unchanged). The
// upcoming/past boundary is the first page's, carried in the cursor: taken
// afresh on each page, a trip that departed between two page loads was
// listed twice.
// =============================================================================

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { listMyTransitTrips } = require('../controllers/marketplaceController');

const BIZ = 'biz-buses';
const DAY = 24 * 60 * 60 * 1000;

// A small evaluator for the where clauses Prisma would run.
const cmp = (a, b) => (a instanceof Date || b instanceof Date ? new Date(a) - new Date(b) : (a < b ? -1 : a > b ? 1 : 0));
const test1 = (row, where) => Object.entries(where).every(([k, v]) => {
    if (k === 'AND') return v.every((w) => test1(row, w));
    if (k === 'OR') return v.some((w) => test1(row, w));
    if (k === 'NOT') return !test1(row, v);
    if (v && typeof v === 'object' && !(v instanceof Date)) {
        return Object.entries(v).every(([op, x]) => ({
            in: () => x.includes(row[k]),
            gte: () => cmp(row[k], x) >= 0,
            gt: () => cmp(row[k], x) > 0,
            lt: () => cmp(row[k], x) < 0,
            lte: () => cmp(row[k], x) <= 0,
        }[op])());
    }
    return v instanceof Date ? cmp(row[k], v) === 0 : row[k] === v;
});
const ordered = (rows, orderBy) => [...rows].sort((a, b) => {
    for (const o of orderBy) {
        const [[k, dir]] = Object.entries(o);
        const c = cmp(a[k], b[k]);
        if (c) return dir === 'desc' ? -c : c;
    }
    return 0;
});

function world(trips) {
    const prisma = {
        businessProfile: { findUnique: jest.fn(async () => ({ id: BIZ, userId: 1 })) },
        transitTrip: {
            findMany: jest.fn(async ({ where, orderBy, take }) => ordered(trips.filter((t) => test1(t, where)), orderBy).slice(0, take)),
        },
    };
    return prisma;
}

// 120 trips already run (one a day, the oldest first in the table), 30
// coming up (one a day from tomorrow), and a cancelled future trip.
const now = Date.now();
const pad = (n) => String(n).padStart(3, '0');
const TRIPS = [
    ...Array.from({ length: 120 }, (_, i) => ({ id: `past-${pad(i)}`, businessProfileId: BIZ, status: 'COMPLETED', departureAt: new Date(now - (120 - i) * DAY) })),
    ...Array.from({ length: 30 }, (_, i) => ({ id: `next-${pad(i)}`, businessProfileId: BIZ, status: 'SCHEDULED', departureAt: new Date(now + (i + 1) * DAY) })),
    { id: 'cancelled-1', businessProfileId: BIZ, status: 'CANCELLED', departureAt: new Date(now + 2.5 * DAY) },
];

async function list(query = {}) {
    const prisma = world(TRIPS);
    let status = 200; let body;
    const req = { app: { get: () => prisma }, user: { id: 1 }, query, headers: {}, method: 'GET' };
    // The owner acts for the business (services/businessActor).
    jest.spyOn(require('../services/businessActor'), 'actorProfile').mockResolvedValue({ id: BIZ });
    await listMyTransitTrips(req, { status(c) { status = c; return this; }, json(b) { body = b; return this; } });
    return { status, body };
}

afterEach(() => jest.restoreAllMocks());

describe('GET /api/marketplace/business/trips', () => {
    test('upcoming trips come first, soonest first, even after 120 past trips', async () => {
        const { status, body } = await list();
        expect(status).toBe(200);
        expect(body.trips.slice(0, 30).map((t) => t.id)).toEqual(Array.from({ length: 30 }, (_, i) => `next-${pad(i)}`));
        // Then the rest, most recent first.
        expect(body.trips[30].id).toBe('cancelled-1');
        expect(body.trips[31].id).toBe('past-119');
        expect(body.trips).toHaveLength(100);
        expect(body.hasMore).toBe(true);
    });

    test('pages through everything once, with no repeats', async () => {
        const seen = [];
        let cursor;
        for (let i = 0; i < 10; i += 1) {
            const { body } = await list({ limit: '40', ...(cursor ? { cursor } : {}) });
            seen.push(...body.trips.map((t) => t.id));
            if (!body.hasMore) break;
            cursor = body.nextCursor;
        }
        expect(seen).toHaveLength(TRIPS.length);
        expect(new Set(seen).size).toBe(TRIPS.length);
        expect(seen.slice(0, 30)).toEqual(Array.from({ length: 30 }, (_, i) => `next-${pad(i)}`));
    });

    test('?status=SCHEDULED gives the scheduled trips, upcoming first', async () => {
        const { body } = await list({ status: 'SCHEDULED' });
        expect(body.trips.map((t) => t.id)).toEqual(Array.from({ length: 30 }, (_, i) => `next-${pad(i)}`));
        expect(body.hasMore).toBe(false);
    });

    test('?status=CANCELLED gives only cancelled trips', async () => {
        const { body } = await list({ status: 'CANCELLED' });
        expect(body.trips.map((t) => t.id)).toEqual(['cancelled-1']);
    });

    test('a cursor that is not one is refused', async () => {
        const { status } = await list({ cursor: 'nonsense' });
        expect(status).toBe(400);
        const badNow = Buffer.from(JSON.stringify({ part: 'past', at: new Date().toISOString(), id: 'x', now: 'not a time' }), 'utf8').toString('base64url');
        expect((await list({ cursor: badNow })).status).toBe(400);
    });

    test('a trip that departs between two page loads is listed once', async () => {
        // next-000 departs a day from now. Page 1 is loaded now; page 2 two
        // days later, when next-000 has departed (and is still SCHEDULED).
        const seen = [];
        const first = await list({ limit: '10' });
        seen.push(...first.body.trips.map((t) => t.id));
        expect(seen[0]).toBe('next-000');
        jest.useFakeTimers({ now: new Date(now + 2 * DAY), doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
        try {
            let cursor = first.body.nextCursor;
            while (cursor) {
                const { body } = await list({ limit: '40', cursor });
                seen.push(...body.trips.map((t) => t.id));
                cursor = body.hasMore ? body.nextCursor : null;
            }
        } finally {
            jest.useRealTimers();
        }
        expect(seen.filter((id) => id === 'next-000')).toHaveLength(1);
        expect(seen).toHaveLength(TRIPS.length);
        expect(new Set(seen).size).toBe(TRIPS.length);
    });
});
