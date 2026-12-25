// Who is on at the support desk, and when someone is next on
// (services/support/shifts.js). Days and times are Ghana time, which is UTC.
'use strict';

const { inShift, isOn, switchTo, onUntil, nextOnAt } = require('../services/support/shifts');

const SUN = 0, MON = 1, TUE = 2, SAT = 6;
const at = (iso) => new Date(`${iso}Z`);
const shift = (day, from, to) => {
    const minutes = (time) => { const [h, m] = time.split(':').map(Number); return h * 60 + m; };
    return { day, startMinute: minutes(from), endMinute: minutes(to) };
};
const agent = (shifts, over = {}) => ({ shifts, switchedOn: null, switchedUntil: null, ...over });

// 2026-12-21 is a Monday.
describe('shifts', () => {
    test('a shift holds its start and not its end', () => {
        const day = [shift(MON, '09:00', '17:00')];
        expect(inShift(day, at('2026-12-21T08:59:59'))).toBe(false);
        expect(inShift(day, at('2026-12-21T09:00:00'))).toBe(true);
        expect(inShift(day, at('2026-12-21T16:59:59'))).toBe(true);
        expect(inShift(day, at('2026-12-21T17:00:00'))).toBe(false);
        expect(inShift(day, at('2026-12-22T10:00:00'))).toBe(false);
        expect(inShift(day, at('2026-12-28T10:00:00'))).toBe(true);
    });

    test('a shift may cross midnight, from Saturday into the next week too', () => {
        const night = [shift(SAT, '22:00', '06:00')];
        expect(inShift(night, at('2026-12-26T21:59:00'))).toBe(false);
        expect(inShift(night, at('2026-12-26T23:00:00'))).toBe(true);
        expect(inShift(night, at('2026-12-27T05:59:00'))).toBe(true);
        expect(inShift(night, at('2026-12-27T06:00:00'))).toBe(false);
    });

    test('a shift until midnight ends as the day does', () => {
        const evening = [shift(MON, '18:00', '00:00')];
        expect(inShift(evening, at('2026-12-21T23:59:00'))).toBe(true);
        expect(inShift(evening, at('2026-12-22T00:00:00'))).toBe(false);
    });

    test('overlapping and touching shifts are one stretch', () => {
        const joined = agent([shift(MON, '09:00', '13:00'), shift(MON, '12:00', '17:00'), shift(MON, '17:00', '19:00')]);
        expect(onUntil(joined, at('2026-12-21T10:00:00'))).toEqual(at('2026-12-21T19:00:00'));
    });
});

describe('the on and off switch', () => {
    const day = [shift(MON, '09:00', '17:00')];

    test('off during a shift lasts until that shift is over; the next one counts again', () => {
        const now = at('2026-12-21T10:00:00');
        const off = agent(day, switchTo(false, day, now));
        expect(off.switchedUntil).toEqual(at('2026-12-21T17:00:00'));
        expect(isOn(off, at('2026-12-21T12:00:00'))).toBe(false);
        expect(isOn(off, at('2026-12-28T10:00:00'))).toBe(true);
    });

    test('on outside a shift lasts twelve hours at most', () => {
        const now = at('2026-12-22T10:00:00');
        const on = agent(day, switchTo(true, day, now));
        expect(isOn(on, at('2026-12-22T21:59:00'))).toBe(true);
        expect(isOn(on, at('2026-12-22T22:00:00'))).toBe(false);
        expect(onUntil(on, now)).toEqual(at('2026-12-22T22:00:00'));
    });

    test('on by hand into a shift runs on to the end of the shift', () => {
        const now = at('2026-12-21T06:00:00');
        const on = agent(day, switchTo(true, day, now));
        expect(on.switchedUntil).toEqual(at('2026-12-21T18:00:00'));
        const early = agent([shift(MON, '09:00', '23:00')], switchTo(true, [shift(MON, '09:00', '23:00')], now));
        expect(onUntil(early, now)).toEqual(at('2026-12-21T23:00:00'));
    });

    test('back on during a shift, or off outside one, goes back to the timetable', () => {
        const timetable = { switchedOn: null, switchedUntil: null };
        expect(switchTo(true, day, at('2026-12-21T10:00:00'))).toEqual(timetable);
        expect(switchTo(false, day, at('2026-12-22T10:00:00'))).toEqual(timetable);
    });
});

describe('when someone is next on', () => {
    test('the earliest start among everyone', () => {
        const agents = [agent([shift(TUE, '09:00', '12:00')]), agent([shift(SUN, '08:00', '12:00')])];
        expect(nextOnAt(agents, at('2026-12-21T12:00:00'))).toEqual(at('2026-12-22T09:00:00'));
        expect(nextOnAt(agents, at('2026-12-22T12:00:00'))).toEqual(at('2026-12-27T08:00:00'));
    });

    test('someone who switched off is next on at their next shift, not in this one', () => {
        const day = [shift(MON, '09:00', '17:00')];
        const now = at('2026-12-21T10:00:00');
        expect(nextOnAt([agent(day, switchTo(false, day, now))], now)).toEqual(at('2026-12-28T09:00:00'));
    });

    test('nothing is promised without a shift', () => {
        expect(nextOnAt([], at('2026-12-21T12:00:00'))).toBeNull();
        expect(nextOnAt([agent([])], at('2026-12-21T12:00:00'))).toBeNull();
    });
});
