'use strict';

/**
 * ROOMS FOR THE DAY AND THE WEEKEND SWITCH: the rules, without a database.
 *
 *   U1. When two stays clash: a night and a night, a day and a day, and a day
 *       and a night by the hotel's check-in and check-out times.
 *   U2. The hours of a day: the hotel's switch, the date, the last call.
 *   U3. A switched-off weekend price counts on no night; never said, as before.
 *   U4. A day stay reads by its hours, never as "0 nights".
 *   U5. A request for the day waits no longer than the day itself.
 *   U6. A day stay is not paid from the wallet, and a stay is DAY or NIGHT.
 */
jest.mock('../src/config/logger', () => ({ error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() }));

const { staysClash, reasonText } = require('../services/hotelRoomAvailability');
const { dayStayOf, readDayStay, dayPriceOf, asksForDay, GUEST_LAST_CALL_MS } = require('../services/hotelDayStay');
const { loadPricing, priceNights } = require('../services/hotelPricingService');
const view = require('../services/reservationView');
const { answerWindowEnds } = require('../services/bookingExpiryService');
const { answerDeadline } = require('../services/reservationWaiting');
const hotels = require('../controllers/hotelMarketplaceController');

const at = (text) => new Date(`${text.length === 10 ? `${text}T00:00` : text}:00.000Z`);
const night = (from, to) => ({ startDatetime: at(from), endDatetime: at(to), dayStay: false });
const forDay = (day, from = '09:00', until = '17:00') => ({ startDatetime: at(`${day}T${from}`), endDatetime: at(`${day}T${until}`), dayStay: true });
const code = (fn) => { try { fn(); } catch (err) { return err.code; } return null; };

describe('U1: when two stays clash', () => {
    const times = { checkInTime: '17:00', checkOutTime: '09:00' };
    test.each([
        ['two nights running', night('2027-01-10', '2027-01-11'), night('2027-01-11', '2027-01-12'), false],
        ['the same night twice', night('2027-01-10', '2027-01-12'), night('2027-01-11', '2027-01-13'), true],
        ['a day before that same night, touching at check-in', forDay('2027-01-10'), night('2027-01-10', '2027-01-11'), false],
        ['a day that runs past check-in', forDay('2027-01-10', '09:00', '17:01'), night('2027-01-10', '2027-01-11'), true],
        ['a day after the last night, touching at check-out', forDay('2027-01-11'), night('2027-01-10', '2027-01-11'), false],
        ['a day that begins before check-out', forDay('2027-01-11', '08:59'), night('2027-01-10', '2027-01-11'), true],
        ['a day in the middle of a longer stay', forDay('2027-01-11'), night('2027-01-10', '2027-01-12'), true],
        ['another day', forDay('2027-01-12'), night('2027-01-10', '2027-01-11'), false],
        ['the same day twice', forDay('2027-01-10'), forDay('2027-01-10'), true],
        ['a morning and an afternoon', forDay('2027-01-10', '08:00', '12:00'), forDay('2027-01-10', '12:00', '16:00'), false],
    ])('%s', (_name, a, b, clash) => {
        expect(staysClash(a, b, times)).toBe(clash);
        expect(staysClash(b, a, times)).toBe(clash);
    });

    test('a time the hotel never gave is midnight; nights never look at the times', () => {
        expect(staysClash(forDay('2027-01-10'), night('2027-01-10', '2027-01-11'), {})).toBe(true);
        expect(staysClash(forDay('2027-01-11'), night('2027-01-10', '2027-01-11'), {})).toBe(false);
        expect(staysClash(night('2027-01-10', '2027-01-11'), night('2027-01-11', '2027-01-12'), { checkInTime: '08:00', checkOutTime: '12:00' })).toBe(false);
    });
});

describe('U2: the hours of a day', () => {
    const hotel = { dayStayOn: true, dayStayFrom: '09:00', dayStayUntil: '17:00' };
    const now = at('2027-01-10T15:30');

    test('a hotel sells the day only with the switch on and both hours', () => {
        expect(dayStayOf(hotel)).toEqual({ from: '09:00', until: '17:00' });
        for (const off of [{ dayStayOn: false }, { dayStayFrom: null }, { dayStayUntil: null }, { dayStayUntil: '09:00' }]) expect(dayStayOf({ ...hotel, ...off })).toBeNull();
        expect(dayStayOf(null)).toBeNull();
        expect(code(() => readDayStay({ ...hotel, dayStayOn: false }, '2027-01-11', { now }))).toBe('DAY_STAY_OFF');
    });

    test('the day as a date: its hours, or why not', () => {
        expect(readDayStay(hotel, '2027-01-11', { now })).toEqual({ start: at('2027-01-11T09:00'), end: at('2027-01-11T17:00'), from: '09:00', until: '17:00' });
        for (const bad of [undefined, null, '', 'today', '2027-02-30', '2027-1-1', 20270111, ['2027-01-11']]) {
            expect([bad, code(() => readDayStay(hotel, bad, { now }))]).toEqual([bad, 'DATES_INVALID']);
        }
        expect(code(() => readDayStay(hotel, '2027-01-09', { now }))).toBe('DATES_PAST');
    });

    test('today until an hour before the end', () => {
        const ask = (time) => code(() => readDayStay(hotel, '2027-01-10', { now: at(`2027-01-10T${time}`), lastCallMs: GUEST_LAST_CALL_MS }));
        expect([ask('00:00'), ask('16:00'), ask('16:01'), ask('23:00')]).toEqual([null, null, 'DAY_STAY_TOO_LATE', 'DAY_STAY_TOO_LATE']);
    });

    test('no day price is unknown, never free', () => {
        expect(dayPriceOf({ dayPriceGhs: '150.5' }).toFixed(2)).toBe('150.50');
        for (const none of [null, undefined, 0, '0.00']) expect(dayPriceOf({ dayPriceGhs: none })).toBeNull();
        expect(dayPriceOf(null)).toBeNull();
    });
});

describe('U3: the weekend switch', () => {
    const room = { id: 'r', roomType: 'STANDARD', basePriceUsdc: 0, weekendPriceUsdc: null, basePriceGhs: '100.00', weekendPriceGhs: '150.00' };
    const friday = at('2027-01-08');
    const prices = async (weekendPriceOn) => {
        const db = {
            hotelRateOverride: { findMany: async () => [{ date: at('2027-01-09'), roomType: 'STANDARD', roomId: null, priceGhs: '900.00' }] },
            businessProfile: { findUnique: async () => ({ weekendNights: [5, 6, 0], weekendPriceOn }) },
        };
        return priceNights(await loadPricing(db, 'b', friday, at('2027-01-11')), room, friday, at('2027-01-11')).map((n) => [n.priceGhs, n.source, n.isWeekend]);
    };

    test('on or never said: the weekend rate counts; off: it does not, and a price for a date still does', async () => {
        const charged = [['150.00', 'WEEKEND', true], ['900.00', 'OVERRIDE', true], ['150.00', 'WEEKEND', true]];
        expect(await prices(true)).toEqual(charged);
        expect(await prices(null)).toEqual(charged);
        expect(await prices(undefined)).toEqual(charged);
        expect(await prices(false)).toEqual([['100.00', 'BASE', false], ['900.00', 'OVERRIDE', false], ['100.00', 'BASE', false]]);
    });
});

describe('U4: how a day stay reads', () => {
    const stay = { ...forDay('2027-01-12'), status: 'PENDING' };

    test('by its hours', () => {
        expect(view.whenWords({ start: stay.startDatetime, end: stay.endDatetime, hotel: true, dayStay: true })).toBe('12 Jan, 09:00 to 17:00, day stay');
        expect(view.whenWords({ start: at('2027-01-12'), end: at('2027-01-14'), hotel: true })).toBe('12 Jan to 14 Jan, 2 nights');
        expect(view.stayKind(stay)).toEqual({ kind: 'DAY', from: '09:00', until: '17:00' });
        expect(view.stayKind(night('2027-01-12', '2027-01-13'))).toEqual({ kind: 'NIGHT', from: null, until: null });
        expect(view.kindOf(stay, false)).toEqual({ kind: null, from: null, until: null });
    });

    test('the guest goes by the hours they booked, not the hotel\'s', () => {
        const hotel = { businessMeta: { checkInTime: '14:00', checkOutTime: '11:00' } };
        expect(view.guestTimes(stay, hotel)).toEqual({ checkInTime: '09:00', checkOutTime: '17:00' });
        expect(view.guestTimes(night('2027-01-12', '2027-01-13'), hotel)).toEqual({ checkInTime: '14:00', checkOutTime: '11:00' });
    });

    test('another day that was offered has its hours too', () => {
        const other = forDay('2027-01-20', '10:00', '16:00');
        expect(view.otherDatesOf({ ...stay, proposedStartDatetime: other.startDatetime, proposedEndDatetime: other.endDatetime, metadata: { offer: { amountGhs: '90.00' } } }))
            .toMatchObject({ checkIn: '2027-01-20', checkOut: '2027-01-20', nights: 0, kind: 'DAY', from: '10:00', until: '16:00', priceGhs: '90.00' });
    });

    test('why a room is not free is said about the day', () => {
        expect(reasonText('NO_PRICE', { dayStay: true })).toBe('This room is not sold for the day.');
        expect(reasonText('BOOKED', { dayStay: true })).toBe('This room is taken during those hours.');
        expect(reasonText('BOOKED')).toBe('This room is booked on some of those nights.');
        expect(reasonText('TOO_SMALL', { dayStay: true })).toBe(reasonText('TOO_SMALL'));
        expect(reasonText(null, { dayStay: true })).toBeNull();
    });
});

test('U5: a request for the day waits no longer than the day itself', () => {
    const stay = forDay('2027-01-12');
    const ends = (since, r = stay) => answerWindowEnds({ since: at(since), minutes: 120, ...r }).toISOString();
    expect(ends('2027-01-12T10:00')).toBe('2027-01-12T12:00:00.000Z');
    expect(ends('2027-01-12T15:50')).toBe('2027-01-12T17:00:00.000Z');
    expect(ends('2027-01-12T15:50', night('2027-01-12', '2027-01-13'))).toBe('2027-01-12T17:50:00.000Z');
    const r = { ...stay, createdAt: at('2027-01-12T15:50'), expiresAt: at('2027-01-12T17:00') };
    expect(answerDeadline(r, { hotel: true, acceptMinutes: 120 }).toISOString()).toBe('2027-01-12T17:00:00.000Z');
    // The guest thinks about another day: they keep their time for that.
    expect(answerDeadline({ ...r, expiresAt: at('2027-01-13T15:00') }, { hotel: true, acceptMinutes: 120 }).toISOString()).toBe('2027-01-13T15:00:00.000Z');
});

describe('U6: what a booking asks for', () => {
    const post = async (body) => {
        const db = { businessProfile: { findUnique: jest.fn() }, $transaction: jest.fn() };
        const out = {};
        await hotels.createHotelReservation({ app: { get: () => db }, params: { bizId: 'B' }, body, user: { id: 1 }, get: () => 'key' },
            { locals: {}, status(c) { out.status = c; return this; }, json(b) { out.body = b; return this; } });
        expect(db.businessProfile.findUnique).not.toHaveBeenCalled();
        expect(db.$transaction).not.toHaveBeenCalled();
        return [out.status, out.body.code];
    };

    test('DAY, NIGHT or nothing', () => {
        expect([undefined, null, '', 'NIGHT', 'DAY'].map(asksForDay)).toEqual([false, false, false, false, true]);
        expect(code(() => asksForDay('day'))).toBe('INVALID_STAY');
    });

    test('a day stay is never paid from the wallet', async () => {
        expect(await post({ stay: 'DAY', day: '2027-01-12', roomId: 'r', payWith: 'WALLET', expectedTotalGhs: '150.00' })).toEqual([409, 'DAY_STAY_PAY_AT_HOTEL']);
        expect(await post({ stay: 'WEEK', roomId: 'r' })).toEqual([400, 'INVALID_STAY']);
    });
});
