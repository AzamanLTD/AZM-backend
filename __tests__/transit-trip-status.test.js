'use strict';

// Ride status taps without a database: what a tap may say, what passengers
// read, and that the notice goes through the app's notification service
// (stored, live, and a phone push) when it is there.

const { parseTap, noticeText, journeyOf, FROM } = require('../services/transitTripStatusService');
const { notifyTripPassengers } = require('../services/transitPassengerNotice');

describe('a crew tap', () => {
    test('the four taps, any case; anything else is refused', () => {
        expect(parseTap({ status: 'boarding' }).event).toBe('BOARDING');
        expect(parseTap({ status: 'DEPARTED', eventId: 'ev_0123456789' })).toMatchObject({ event: 'DEPARTED', eventId: 'ev_0123456789' });
        expect(() => parseTap({ status: 'COMPLETED' })).toThrow(expect.objectContaining({ code: 'STATUS_INVALID' }));
        expect(() => parseTap({ status: 'SCHEDULED' })).toThrow(expect.objectContaining({ code: 'STATUS_INVALID' }));
        expect(() => parseTap({})).toThrow(expect.objectContaining({ code: 'STATUS_INVALID' }));
    });

    test('a delay needs minutes and a reason, because every passenger is told', () => {
        expect(parseTap({ status: 'DELAYED', minutes: 20, reason: '  Tyre change ' })).toMatchObject({ minutes: 20, reason: 'Tyre change' });
        expect(() => parseTap({ status: 'DELAYED', minutes: 20 })).toThrow(expect.objectContaining({ code: 'DELAY_REASON_REQUIRED' }));
        expect(parseTap({ status: 'DELAYED', minutes: '20', reason: 'x' }).minutes).toBe(20);
        for (const minutes of [0, -5, 2.5, 'soon', 721, undefined]) {
            expect(() => parseTap({ status: 'DELAYED', minutes, reason: 'x' })).toThrow(expect.objectContaining({ code: 'DELAY_MINUTES_INVALID' }));
        }
        expect(parseTap({ status: 'DELAYED', minutes: 20, reason: 'r'.repeat(400) }).reason).toHaveLength(200);
    });

    test('an event id is short and plain', () => {
        expect(() => parseTap({ status: 'BOARDING', eventId: 'short' })).toThrow(expect.objectContaining({ code: 'EVENT_ID_INVALID' }));
        expect(() => parseTap({ status: 'BOARDING', eventId: 'has spaces in it' })).toThrow(expect.objectContaining({ code: 'EVENT_ID_INVALID' }));
    });

    test('the order: arrival only after departure; nothing after arrival', () => {
        expect(FROM.ARRIVED).toEqual(['DEPARTED']);
        expect(FROM.BOARDING).not.toContain('DEPARTED');
        expect(FROM.DEPARTED).not.toContain('DEPARTED');
        for (const event of Object.keys(FROM)) {
            expect(FROM[event]).not.toContain('ARRIVED');
            expect(FROM[event]).not.toContain('CANCELLED');
        }
    });
});

describe('what passengers read', () => {
    const trip = { origin: 'Accra Circle', destination: 'Kumasi Asafo', metadata: { departedAt: '2026-12-24T06:20:00.000Z' } };

    test('late before leaving: why, and when it now leaves (GMT)', () => {
        expect(noticeText(trip, { event: 'DELAYED', minutes: 20, reason: 'Tyre change', onRoad: false, expectedDepartureAt: '2026-12-24T06:20:00.000Z' }))
            .toEqual({
                title: 'Running 20 min late',
                body: 'Accra Circle to Kumasi Asafo is running 20 minutes late: Tyre change. Now leaving about 06:20 (GMT).',
            });
    });

    test('late on the road: the new arrival', () => {
        expect(noticeText(trip, { event: 'DELAYED', minutes: 25, reason: 'Traffic', onRoad: true, expectedArrivalAt: '2026-12-24T11:15:00.000Z' }).body)
            .toContain('Now expected at Kumasi Asafo about 11:15 (GMT).');
    });

    test('boarding, departed and arrived', () => {
        expect(noticeText(trip, { event: 'BOARDING' }).title).toBe('Boarding now');
        expect(noticeText(trip, { event: 'DEPARTED' }).body).toContain('left at 06:20 (GMT)');
        expect(noticeText(trip, { event: 'ARRIVED' }).body).toContain('has arrived at Kumasi Asafo');
    });
});

describe('telling passengers', () => {
    test('through the notification service when there is one: one per live booking', async () => {
        const sent = [];
        const prisma = {
            transitBooking: {
                findMany: jest.fn(async ({ where }) => {
                    expect(where).toMatchObject({ tripId: 't1', status: { in: ['PENDING', 'CONFIRMED', 'IN_PROGRESS'] } });
                    return [{ id: 'b1', customerId: 7, seats: [] }, { id: 'b2', customerId: 8, seats: [] }];
                }),
            },
            notification: { create: jest.fn() },
        };
        const notify = { sendNotification: jest.fn(async (n) => { sent.push(n); if (n.userId === 8) throw new Error('down'); }) };
        const r = await notifyTripPassengers(prisma, {
            tripId: 't1', title: 'Boarding now', bodyFor: () => 'Go', action: 'TRANSIT_TRIP_BOARDING', notify,
        });
        expect(r).toEqual({ told: 1, failed: 1, bySms: 0, notReached: 0 });
        expect(prisma.notification.create).not.toHaveBeenCalled();
        expect(sent[0]).toMatchObject({
            userId: 7, title: 'Boarding now', body: 'Go', category: 'GENERAL',
            actionPayload: { route: '/marketplace/transit/my-trips', action: 'TRANSIT_TRIP_BOARDING', bookingId: 'b1', tripId: 't1' },
        });
    });
});

describe('where the coach is, for My trips', () => {
    const trip = (status, metadata = {}) => ({
        id: 't1', status, metadata,
        departureAt: new Date('2026-12-24T06:20:00Z'), arrivalAt: new Date('2026-12-24T10:50:00Z'),
    });
    const delay = { minutes: 20, reason: 'Tyre change', onRoad: false, expectedDepartureAt: '2026-12-24T06:20:00.000Z' };

    test('a delay shows while the coach is late, boarding or on the road', () => {
        expect(journeyOf(trip('DELAYED', { delay })).delay).toMatchObject({ minutes: 20, reason: 'Tyre change' });
        expect(journeyOf(trip('BOARDING', { delay })).delay).not.toBeNull();
        expect(journeyOf(trip('DEPARTED', { delay, departedAt: '2026-12-24T06:25:00Z' }))).toMatchObject({
            status: 'DEPARTED', departedAt: '2026-12-24T06:25:00Z',
        });
    });

    test('after arrival, or with no delay, there is none; no trip is null', () => {
        expect(journeyOf(trip('ARRIVED', { delay, arrivedAt: 'x' }))).toMatchObject({ delay: null, arrivedAt: 'x' });
        expect(journeyOf(trip('SCHEDULED')).delay).toBeNull();
        expect(journeyOf(null)).toBeNull();
    });
});

test('passenger updates include the latest terminals without inventing missing stops', () => {
    const current = journeyOf({ status: 'BOARDING', origin: ' Circle ', destination: 'Tamale' });
    expect(current).toMatchObject({ origin: 'Circle', destination: 'Tamale' });
    expect(journeyOf({ status: 'BOARDING', destination: '  ' })).toMatchObject({ origin: null, destination: null });
});
