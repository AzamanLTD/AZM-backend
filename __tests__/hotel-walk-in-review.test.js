'use strict';

const { createWalkIn } = require('../services/hotelWalkIn');

const now = new Date('2026-12-29T10:00:00Z');
const desk = { roomId: 'one', guestName: 'Ama', partySize: 2 };
const review = { ...desk, expectedTotalGhs: '120.00', expectedArrivalDay: '2026-12-29' };

function hotel(change = {}) {
    const room = { id: 'one', businessProfileId: 'stay', status: 'AVAILABLE', roomType: 'Twin', capacity: 2,
        basePriceGhs: 120, dayPriceGhs: 120 };
    const prices = { weekendPriceOn: false, dayStayOn: true, dayStayFrom: '08:00', dayStayUntil: '17:00' };
    const db = {
        hotelRoom: { findFirst: async () => room },
        businessProfile: { findUnique: async () => prices },
        hotelRateOverride: { findMany: async () => [] },
        hotelRoomBlock: { findFirst: async () => null },
        reservation: { findMany: async () => [] },
    };
    const tx = {
        ...db,
        $executeRaw: jest.fn(),
        businessProfile: { findUnique: async () => ({ ...prices, ...change.hours }) },
        hotelRateOverride: { findMany: async () => change.rates || [] },
        hotelRoom: {
            findFirst: async () => ({ ...room, ...change.room }),
            updateMany: jest.fn(async () => ({ count: change.count ?? 1 })),
        },
        reservation: {
            findMany: async () => [],
            findUnique: async () => null,
            findFirst: async () => null,
            create: jest.fn(async ({ data }) => ({ id: 'visit', ...data })),
        },
    };
    db.$transaction = jest.fn(fn => fn(tx));
    return { db, tx, checkIn: body => createWalkIn(db, 'stay', body, { now }) };
}

describe('review of a walk-in before the room is occupied', () => {
    test.each([desk, review, { ...review, stay: 'DAY' }])('keeps a matching or older desk request', async body => {
        const { checkIn, tx } = hotel();
        const saved = await checkIn(body);
        expect(saved.status).toBe('CHECKED_IN');
        expect(saved.amountGhs.toFixed(2)).toBe('120.00');
        if (body.expectedTotalGhs) {
            expect(tx.hotelRoom.updateMany).toHaveBeenCalledWith(expect.objectContaining({
                where: expect.objectContaining({ capacity: 2, businessProfileId: 'stay', status: 'AVAILABLE', roomType: 'Twin' }),
            }));
        }
    });
    test.each([{ expectedArrivalDay: '2026-12-28' }, { expectedTotalGhs: '120.01' },
        { expectedTotalGhs: null }, { expectedArrivalDay: undefined }])('refuses a changed or incomplete review before writing', async patch => {
        const { db, checkIn } = hotel();
        await expect(checkIn({ ...review, ...patch })).rejects.toMatchObject({ code: 'WALK_IN_CHANGED', statusCode: 409 });
        expect(db.$transaction).not.toHaveBeenCalled();
    });
    test.each([
        ['NIGHT', { room: { basePriceGhs: '120.01' } }],
        ['NIGHT', { rates: [{ date: now, priceGhs: '99' }] }],
        ['DAY', { hours: { dayStayUntil: '14:00' } }],
        ['DAY', { room: { dayPriceGhs: '110' } }],
    ])('rejects a change during the %s claim inside the transaction', async (stay, change) => {
        const { checkIn, tx } = hotel(change);
        await expect(checkIn({ ...review, stay })).rejects.toMatchObject({ code: 'WALK_IN_CHANGED' });
        expect(tx.hotelRoom.updateMany).toHaveBeenCalledTimes(1);
    });
    test('a competing claim cannot succeed', async () => {
        await expect(hotel({ count: 0 }).checkIn(review)).rejects.toMatchObject({ code: 'ROOM_NOT_READY' });
    });
});
