/**
 * Booking a table without a database: which table a party gets, the day's
 * slots (opening hours, capacity, the rule's cap, open tables), and the
 * routes' guards.
 */
const svc = require('../services/tableBookingService');

const { pickTable, slotsFor, windowsFor, seatsOf, parseDay } = svc._internal;

const T = (id, seats) => ({ id, label: id.toUpperCase(), locationId: 'l1', metadata: seats == null ? {} : { seats } });
const at = (hhmm, day = '2026-12-24') => new Date(`${day}T${hhmm}:00.000Z`);
const booking = (tableId, from, to, id = `${tableId}-${from}`) => ({ id, tableId, startsAt: at(from), endsAt: at(to) });

describe('which table a party gets', () => {
    const tables = [T('t2', 2), T('t4', 4), T('t6', 6), T('tx', null)];

    test('the smallest table that seats the party', () => {
        expect(pickTable({ tables, busy: [], partySize: 2, start: at('19:00'), end: at('20:30') }).id).toBe('t2');
        expect(pickTable({ tables, busy: [], partySize: 3, start: at('19:00'), end: at('20:30') }).id).toBe('t4');
        expect(pickTable({ tables, busy: [], partySize: 5, start: at('19:00'), end: at('20:30') }).id).toBe('t6');
        expect(pickTable({ tables, busy: [], partySize: 7, start: at('19:00'), end: at('20:30') })).toBeNull();
    });

    test('a table without a seat count seats four', () => {
        expect(seatsOf(T('tx', null))).toBe(4);
        expect(seatsOf(T('t9', 0))).toBe(4);
    });

    test('never a table booked over the same time; back-to-back is fine', () => {
        const busy = [booking('t2', '19:00', '20:30'), booking('t4', '18:00', '19:30')];
        // t2 taken, t4 overlaps, tx (4 seats, label TX) is next after t4
        expect(pickTable({ tables, busy, partySize: 2, start: at('19:00'), end: at('20:30') }).id).toBe('tx');
        expect(pickTable({ tables, busy, partySize: 2, start: at('20:30'), end: at('22:00') }).id).toBe('t2');
    });

    test('a table with an open bill is not given for a time starting before it can clear', () => {
        const open = new Set(['t2']);
        const now = at('18:50');
        const openUntil = new Date(now.getTime() + 90 * 60000);
        expect(pickTable({ tables, busy: [], partySize: 2, start: at('19:00'), end: at('20:30'), openTableIds: open, openUntil }).id).toBe('t4');
        expect(pickTable({ tables, busy: [], partySize: 2, start: at('21:00'), end: at('22:30'), openTableIds: open, openUntil }).id).toBe('t2');
    });
});

describe('the day\'s slots', () => {
    const tables = [T('t2', 2), T('t4', 4)];
    const day = parseDay('2026-12-24'); // a Thursday
    const now = at('08:00');

    test('opening hours from the general rules; a booking holds 90 minutes', () => {
        const rules = [{ isActive: true, serviceItemId: null, dayOfWeek: [4], startTime: '18:00', endTime: '21:00', slotDurationMins: 30, maxBookingsPerSlot: 5 }];
        const { slots, defaultHours } = slotsFor({ day, rules, tables, busy: [], partySize: 2, now });
        expect(defaultHours).toBe(false);
        expect(slots.map((s) => s.startsAt.slice(11, 16))).toEqual(['18:00', '18:30', '19:00', '19:30']);
        expect(slots.every((s) => s.available)).toBe(true);
    });

    test('closed on a day the hours do not cover; default hours only when none are set', () => {
        const rules = [{ isActive: true, serviceItemId: null, dayOfWeek: [5, 6], startTime: '18:00', endTime: '22:00' }];
        expect(windowsFor(day, rules).windows).toEqual([]);
        const none = windowsFor(day, []);
        expect(none.defaultHours).toBe(true);
        expect(none.windows[0].start.toISOString()).toBe('2026-12-24T12:00:00.000Z');
        // A room-type or service rule is not the restaurant's opening hours.
        expect(windowsFor(day, [{ isActive: true, serviceItemId: 'room', dayOfWeek: [], startTime: '00:00', endTime: '23:00' }]).defaultHours).toBe(true);
    });

    test('a time is unavailable when every table that fits is booked', () => {
        const rules = [{ isActive: true, serviceItemId: null, dayOfWeek: [], startTime: '18:00', endTime: '21:00', slotDurationMins: 30 }];
        const busy = [booking('t4', '19:00', '20:30')];
        const four = slotsFor({ day, rules, tables, busy, partySize: 4, now }).slots;
        const at19 = (list) => list.filter((s) => s.startsAt.slice(11, 16) >= '18:00').map((s) => [s.startsAt.slice(11, 16), s.available]);
        expect(at19(four)).toEqual([['18:00', false], ['18:30', false], ['19:00', false], ['19:30', false]]);
        // 18:00-19:30 overlaps the 19:00 booking of the only four-seat table.
        // A pair still fits at t2.
        expect(slotsFor({ day, rules, tables, busy, partySize: 2, now }).slots.every((s) => s.available)).toBe(true);
    });

    test('the rule\'s cap on bookings starting together', () => {
        const rules = [{ isActive: true, serviceItemId: null, dayOfWeek: [], startTime: '18:00', endTime: '21:00', slotDurationMins: 30, maxBookingsPerSlot: 1 }];
        const busy = [booking('t4', '18:00', '19:30')];
        const s = slotsFor({ day, rules, tables, busy, partySize: 2, now }).slots;
        expect(s.find((x) => x.startsAt.slice(11, 16) === '18:00').available).toBe(false);
        expect(s.find((x) => x.startsAt.slice(11, 16) === '18:30').available).toBe(true);
    });

    test('nothing in the past or sooner than 15 minutes', () => {
        const rules = [{ isActive: true, serviceItemId: null, dayOfWeek: [], startTime: '18:00', endTime: '21:00', slotDurationMins: 30 }];
        const s = slotsFor({ day, rules, tables, busy: [], partySize: 2, now: at('18:20') }).slots;
        expect(s.map((x) => x.startsAt.slice(11, 16))).toEqual(['19:00', '19:30']);
    });

    test('a day must be a real date', () => {
        expect(() => parseDay('2026-02-30')).toThrow(expect.objectContaining({ code: 'INVALID_DATE' }));
        expect(() => parseDay('tomorrow')).toThrow(expect.objectContaining({ code: 'INVALID_DATE' }));
    });
});

describe('routes', () => {
    const src = require('fs').readFileSync(require.resolve('../routes/dineInRoutes.js'), 'utf8');
    test('business booking routes are KYB-gated and need a reservations or tables right', () => {
        const lines = src.split('\n').filter((l) => /router\.(get|post)\('\/bookings\/business/.test(l));
        expect(lines).toHaveLength(6); // with confirm
        for (const l of lines) expect(l).toMatch(/protect, kybGate, bookings(Read|Write),/);
        expect(src).toMatch(/const bookingsWrite = requirePermission\(\['reservations\.manage', 'restaurant\.tables\.manage'\]\)/);
    });
    test('guest writes need an active account', () => {
        for (const path of ["'/bookings'", "'/bookings/:id/cancel'", "'/bookings/waitlist'", "'/bookings/waitlist/:id/leave'"]) {
            const line = src.split('\n').find((l) => l.includes(`router.post(${path},`));
            expect(line).toMatch(/protectActive/);
        }
    });
});
