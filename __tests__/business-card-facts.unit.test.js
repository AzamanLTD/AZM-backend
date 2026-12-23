'use strict';
// Stub-level contract for the place-card facts: shape, omission and failure
// isolation. Query correctness against the real schema is pinned in
// business-card-facts.pg.test.js (a stub accepts any enum value or column).

const { attachCardFacts } = require('../services/businessCardFactsService');

const NOW = new Date('2026-12-16T10:00:00.000Z');
const row = (id, category) => ({ id, category });

function stubPrisma(over = {}) {
    return {
        transitTrip: { groupBy: jest.fn(async () => []) },
        businessProduct: {
            groupBy: jest.fn(async ({ _avg, _count }) => (_avg
                ? [{ businessProfileId: 'e1', _avg: { preparationMins: 14.6 } }]
                : [{ businessProfileId: 's1', _count: { _all: 3 } }])),
        },
        hotelRoom: {
            findMany: jest.fn(async () => [
                { id: 'r1', businessProfileId: 'h1', status: 'AVAILABLE', currentReservationId: null, roomBlocks: [] },
                { id: 'r2', businessProfileId: 'h1', status: 'AVAILABLE', currentReservationId: null, roomBlocks: [{ id: 'b' }] },
            ]),
            groupBy: jest.fn(async () => [{ businessProfileId: 'h1', _min: { basePriceGhs: { toString: () => '380.50' } } }]),
        },
        reservation: { findMany: jest.fn(async () => []) },
        $queryRaw: jest.fn(async () => [
            { businessProfileId: 'l1', departureAt: new Date('2026-12-16T12:00:00.000Z'), availableSeats: 9 },
        ]),
        ...over,
    };
}

describe('attachCardFacts (stubbed client)', () => {
    test('attaches the app field names per vertical and omits fuel', async () => {
        const rows = [row('e1', 'FOOD_BEVERAGE'), row('s1', 'RETAIL'), row('h1', 'HOSPITALITY'), row('l1', 'LOGISTICS'), row('f1', 'FUEL')];
        await attachCardFacts(stubPrisma(), rows, { now: NOW });
        expect(rows[0].cardFacts).toEqual({ prepMins: 15 });
        expect(rows[1].cardFacts).toEqual({ itemCount: 3 });
        expect(rows[2].cardFacts).toEqual({ roomsFree: 1, nightlyFromGhs: 380.5 });
        expect(rows[3].cardFacts).toEqual({ nextDepartureAt: '2026-12-16T12:00:00.000Z', seatsLeft: 9 });
        expect('cardFacts' in rows[4]).toBe(false);
    });

    test('an unknown fact leaves the key out entirely, never 0', async () => {
        const rows = [row('e2', 'FOOD_BEVERAGE'), row('h2', 'HOSPITALITY')];
        await attachCardFacts(stubPrisma(), rows, { now: NOW });
        expect('cardFacts' in rows[0]).toBe(false);
        expect('cardFacts' in rows[1]).toBe(false);
    });

    test('a failing read loses only its own fact and never throws', async () => {
        const warn = jest.fn();
        const rows = [row('e1', 'FOOD_BEVERAGE'), row('h1', 'HOSPITALITY')];
        const prisma = stubPrisma({
            hotelRoom: {
                findMany: jest.fn(async () => [
                    { id: 'r1', businessProfileId: 'h1', status: 'AVAILABLE', currentReservationId: null, roomBlocks: [] },
                ]),
                groupBy: jest.fn(async () => { throw new Error('column "basePriceGhs" does not exist'); }),
            },
        });
        await expect(attachCardFacts(prisma, rows, { now: NOW, logger: { warn } })).resolves.toBe(rows);
        expect(rows[0].cardFacts).toEqual({ prepMins: 15 });
        expect(rows[1].cardFacts).toEqual({ roomsFree: 1 });
        expect(warn).toHaveBeenCalledTimes(1);
    });

    test('a client that has none of the tables (older stubs) is tolerated', async () => {
        const rows = [row('e1', 'FOOD_BEVERAGE')];
        await expect(attachCardFacts({}, rows, { now: NOW })).resolves.toBe(rows);
        expect('cardFacts' in rows[0]).toBe(false);
    });

    test('one batched read per vertical for the whole page', async () => {
        const prisma = stubPrisma();
        const rows = Array.from({ length: 30 }, (_, i) => row(`x${i}`, ['FOOD_BEVERAGE', 'RETAIL', 'HOSPITALITY', 'LOGISTICS'][i % 4]));
        await attachCardFacts(prisma, rows, { now: NOW });
        expect(prisma.businessProduct.groupBy).toHaveBeenCalledTimes(2);
        expect(prisma.hotelRoom.findMany).toHaveBeenCalledTimes(1);
        expect(prisma.hotelRoom.groupBy).toHaveBeenCalledTimes(1);
        expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
        expect(prisma.transitTrip.groupBy).toHaveBeenCalledTimes(1);
    });
});

test('route facts are directional, bounded and isolated by operator', async () => {
    const prisma = stubPrisma();
    prisma.transitTrip.groupBy.mockResolvedValue([
        { businessProfileId: 'l1', origin: 'Tamale', destination: 'Kumasi' },
        ...Array.from({ length: 8 }, (_, i) => ({ businessProfileId: 'l2', origin: 'Accra', destination: 'Stop ' + i })),
    ]);
    const rows = [row('l1', 'LOGISTICS'), row('l2', 'LOGISTICS')];
    await attachCardFacts(prisma, rows, { now: NOW });
    expect(prisma.transitTrip.groupBy.mock.calls[0][0].where).toEqual({
        businessProfileId: { in: ['l1', 'l2'] }, departureAt: { gt: NOW },
        status: { in: ['SCHEDULED', 'BOARDING', 'DELAYED', 'ACTIVE'] },
    });
    expect(rows[0].cardFacts.routes).toEqual([{ origin: 'Tamale', destination: 'Kumasi' }]);
    expect(rows[1].cardFacts.routes).toHaveLength(6);
    prisma.transitTrip.groupBy.mockRejectedValue(new Error('unavailable'));
    const fallback = [row('l1', 'LOGISTICS')];
    await attachCardFacts(prisma, fallback, { now: NOW });
    expect(fallback[0].cardFacts.seatsLeft).toBe(9);
    expect(fallback[0].cardFacts.routes).toBeUndefined();
});
