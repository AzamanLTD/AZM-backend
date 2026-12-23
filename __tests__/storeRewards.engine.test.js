/**
 * Store rewards: the pure rules engine. Every date is a fixed instant passed in;
 * nothing here reads the clock, so no test depends on today or the weekday.
 */
const engine = require('../services/storeRewards/engine');

const ACCRA = 'Africa/Accra'; // UTC all year
const LAGOS_PLUS_ONE = 'Africa/Lagos'; // UTC+1 all year
const at = (iso) => new Date(iso);
const order = (id, iso, amount = 1000) => ({ id, createdAt: at(iso), amountPesewas: amount });

describe('cedi as pesewas', () => {
    test('exact, no floats', () => {
        expect(engine.toPesewas('12.5')).toBe(1250);
        expect(engine.toPesewas('0.07')).toBe(7);
        expect(engine.toPesewas('19.99')).toBe(1999);
        expect(engine.fromPesewas(1250)).toBe('12.50');
        expect(engine.fromPesewas(5)).toBe('0.05');
    });
    test('unknown stays unknown, never 0', () => {
        expect(engine.toPesewas(null)).toBeNull();
        expect(engine.toPesewas('')).toBeNull();
        expect(engine.toPesewas('abc')).toBeNull();
        expect(engine.toPesewas('-3')).toBeNull();
        expect(engine.fromPesewas(null)).toBeNull();
    });
});

describe('the business calendar', () => {
    test('a week runs Monday to Sunday', () => {
        // 2026-12-13 is a Sunday, 2026-12-14 a Monday.
        expect(engine.weekKeyOf(at('2026-12-13T23:59:59Z'), ACCRA)).toBe('2026-12-07');
        expect(engine.weekKeyOf(at('2026-12-14T00:00:00Z'), ACCRA)).toBe('2026-12-14');
        expect(engine.isMondayKey('2026-12-14')).toBe(true);
        expect(engine.isMondayKey('2026-12-13')).toBe(false);
        expect(engine.isMondayKey('2026-02-30')).toBe(false);
    });

    test('the week boundary follows the business timezone', () => {
        // Sunday 23:30 UTC is already Monday 00:30 in Lagos (UTC+1).
        expect(engine.weekKeyOf(at('2026-12-13T23:30:00Z'), ACCRA)).toBe('2026-12-07');
        expect(engine.weekKeyOf(at('2026-12-13T23:30:00Z'), LAGOS_PLUS_ONE)).toBe('2026-12-14');
    });

    test('week bounds are instants in that zone', () => {
        const accra = engine.weekBounds('2026-12-07', ACCRA);
        expect(accra.start.toISOString()).toBe('2026-12-07T00:00:00.000Z');
        expect(accra.end.toISOString()).toBe('2026-12-14T00:00:00.000Z');
        const lagos = engine.weekBounds('2026-12-07', LAGOS_PLUS_ONE);
        expect(lagos.start.toISOString()).toBe('2026-12-06T23:00:00.000Z');
        expect(lagos.end.toISOString()).toBe('2026-12-13T23:00:00.000Z');
    });

    test('the last closed week is the one before the current week', () => {
        expect(engine.lastClosedWeekKey(at('2026-12-16T10:00:00Z'), ACCRA)).toBe('2026-12-07');
        expect(engine.lastClosedWeekKey(at('2026-12-14T00:00:00Z'), ACCRA)).toBe('2026-12-07');
        expect(engine.lastClosedWeekKey(at('2026-12-13T23:59:59Z'), ACCRA)).toBe('2026-11-30');
    });

    test('timezones are validated', () => {
        expect(engine.isValidTimezone('Africa/Accra')).toBe(true);
        expect(engine.isValidTimezone('Mars/Olympus')).toBe(false);
    });
});

describe('streaks', () => {
    const wk = (n) => `2026-12-${String(7 + n * 7).padStart(2, '0')}T12:00:00Z`; // noon Monday of week n (n=0 is 7 Dec)
    const fourWeeks = [order('a', wk(0)), order('b', wk(1)), order('c', wk(2)), order('d', wk(3))];

    test('consecutive weeks make one run; several orders in a week count once', () => {
        const orders = [...fourWeeks, order('e', '2026-12-08T12:00:00Z')];
        const runs = engine.streakRuns(orders, 'WEEK', 0, ACCRA);
        expect(runs).toHaveLength(1);
        expect(runs[0].length).toBe(4);
    });

    test('a missed week breaks the streak unless grace forgives it', () => {
        const gap = [order('a', wk(0)), order('b', wk(1)), order('d', wk(3))];
        expect(engine.streakRuns(gap, 'WEEK', 0, ACCRA).map((r) => r.length)).toEqual([2, 1]);
        expect(engine.streakRuns(gap, 'WEEK', 1, ACCRA).map((r) => r.length)).toEqual([3]);
    });

    test('current streak is judged against the injected clock', () => {
        const now = at('2026-12-30T09:00:00Z'); // week 3 (28 Dec) is the current week
        expect(engine.streakSummary(fourWeeks, 'WEEK', 0, ACCRA, now)).toMatchObject({ current: 4, longest: 4 });
        // Two weeks later with nothing since: broken, a known 0, longest remembered.
        const later = at('2027-01-13T09:00:00Z');
        expect(engine.streakSummary(fourWeeks, 'WEEK', 0, ACCRA, later)).toMatchObject({ current: 0, longest: 4 });
        // One week quiet is still alive with a week of grace.
        const oneQuiet = at('2027-01-06T09:00:00Z');
        expect(engine.streakSummary(fourWeeks, 'WEEK', 1, ACCRA, oneQuiet).current).toBe(4);
    });

    test('daily streaks use the local calendar day', () => {
        const orders = [order('a', '2026-12-10T23:30:00Z'), order('b', '2026-12-11T00:30:00Z')];
        // Accra: two different days in a row. Lagos (+1): both fall on 11 Dec, so one day.
        expect(engine.streakRuns(orders, 'DAY', 0, ACCRA)).toHaveLength(1);
        expect(engine.streakRuns(orders, 'DAY', 0, ACCRA)[0].length).toBe(2);
        expect(engine.streakRuns(orders, 'DAY', 0, LAGOS_PLUS_ONE)[0].length).toBe(1);
    });
});

describe('what a rule has earned', () => {
    const rule = (over) => ({ id: 'r1', kind: 'ORDER_COUNT', threshold: 3, thresholdCedi: null, streakUnit: 'WEEK', graceUnits: 0, repeatable: false, ...over });
    const many = (n) => Array.from({ length: n }, (_, i) => order(`o${i}`, `2026-12-0${(i % 8) + 1}T10:00:00Z`));

    test('order count: one reward per full block, once only unless repeatable', () => {
        expect(engine.earnedCycles(rule(), many(2), ACCRA)).toEqual([]);
        expect(engine.earnedCycles(rule(), many(3), ACCRA)).toHaveLength(1);
        expect(engine.earnedCycles(rule(), many(7), ACCRA)).toHaveLength(1);
        expect(engine.earnedCycles(rule({ repeatable: true }), many(7), ACCRA)).toHaveLength(2);
    });

    test('the key is stable, so one qualifying event can issue only once', () => {
        const a = engine.earnedCycles(rule({ repeatable: true }), many(6), ACCRA).map((c) => c.key);
        const b = engine.earnedCycles(rule({ repeatable: true }), many(6), ACCRA).map((c) => c.key);
        expect(a).toEqual(b);
        expect(new Set(a).size).toBe(a.length);
    });

    test('spend in cedi', () => {
        const spendRule = rule({ kind: 'SPEND_CEDI', threshold: 0, thresholdCedi: '100.00' });
        expect(engine.earnedCycles(spendRule, [order('a', '2026-12-01T10:00:00Z', 6000), order('b', '2026-12-02T10:00:00Z', 3999)], ACCRA)).toEqual([]);
        expect(engine.earnedCycles(spendRule, [order('a', '2026-12-01T10:00:00Z', 6000), order('b', '2026-12-02T10:00:00Z', 4000)], ACCRA)).toHaveLength(1);
    });

    test('spend with an unknown order amount earns nothing and shows no figure', () => {
        const spendRule = rule({ kind: 'SPEND_CEDI', threshold: 0, thresholdCedi: '10.00' });
        const orders = [order('a', '2026-12-01T10:00:00Z', 5000), { id: 'b', createdAt: at('2026-12-02T10:00:00Z'), amountPesewas: null }];
        expect(engine.earnedCycles(spendRule, orders, ACCRA)).toEqual([]);
        expect(engine.sumSpend(orders)).toBeNull();
        expect(engine.ruleProgress(spendRule, orders, ACCRA, at('2026-12-03T00:00:00Z'))).toMatchObject({ current: null, remaining: null });
    });

    test('streak: reaching the target in one run earns one reward; a new run earns again only if repeatable', () => {
        const streakRule = rule({ kind: 'ORDER_STREAK', threshold: 2 });
        const run1 = [order('a', '2026-12-07T10:00:00Z'), order('b', '2026-12-14T10:00:00Z')];
        const run2 = [order('c', '2027-01-11T10:00:00Z'), order('d', '2027-01-18T10:00:00Z')];
        expect(engine.earnedCycles(streakRule, run1, ACCRA)).toHaveLength(1);
        expect(engine.earnedCycles(streakRule, [...run1, ...run2], ACCRA)).toHaveLength(1);
        expect(engine.earnedCycles({ ...streakRule, repeatable: true }, [...run1, ...run2], ACCRA)).toHaveLength(2);
    });

    test('progress to the next reward', () => {
        expect(engine.ruleProgress(rule(), many(4), ACCRA, at('2026-12-10T00:00:00Z'))).toMatchObject({ unit: 'orders', current: 1, target: 3, remaining: 2 });
        const streakRule = rule({ kind: 'ORDER_STREAK', threshold: 4 });
        const p = engine.ruleProgress(streakRule, [order('a', '2026-12-07T10:00:00Z'), order('b', '2026-12-14T10:00:00Z')], ACCRA, at('2026-12-15T00:00:00Z'));
        expect(p).toMatchObject({ unit: 'weeks', current: 2, target: 4, remaining: 2, streak: { current: 2, longest: 2 } });
    });
});

describe('the discount a voucher gives', () => {
    test('percent, fixed, minimum spend, and never more than the order', () => {
        expect(engine.discountFor({ type: 'DISCOUNT_PERCENT', percentOff: '20.00', minSpendCedi: null }, 5000, null)).toBe(1000);
        expect(engine.discountFor({ type: 'DISCOUNT_PERCENT', percentOff: '12.50' }, 1000, null)).toBe(125);
        expect(engine.discountFor({ type: 'DISCOUNT_FIXED', amountOffCedi: '30.00' }, 2000, null)).toBe(2000);
        expect(engine.discountFor({ type: 'DISCOUNT_FIXED', amountOffCedi: '10.00', minSpendCedi: '50.00' }, 4999, null)).toBe(0);
        expect(engine.discountFor({ type: 'DISCOUNT_FIXED', amountOffCedi: '10.00' }, 4000, 500)).toBe(500);
    });
    test('unknown when it cannot be worked out', () => {
        expect(engine.discountFor({ type: 'DISCOUNT_PERCENT', percentOff: '10.00' }, null, null)).toBeNull();
        expect(engine.discountFor({ type: 'FREE_ITEM', itemName: 'Coffee' }, 5000, null)).toBeNull();
    });
});

describe('the weekly draw', () => {
    test('entries are capped per customer and come only from activity', () => {
        const entries = engine.drawEntriesFromCounts({ 7: 25, 3: 2, 9: 0 }, 10);
        expect(entries).toEqual([{ userId: 3, orders: 2, entries: 2 }, { userId: 7, orders: 25, entries: 10 }]);
    });

    test('the same seed and entries always give the same winners', () => {
        const entries = [1, 2, 3, 4, 5, 6].map((id) => ({ userId: id, entries: id }));
        const a = engine.pickWinners(entries, 3, 'seed-one');
        expect(engine.pickWinners(entries, 3, 'seed-one')).toEqual(a);
        expect(new Set(a).size).toBe(3);
        expect(engine.pickWinners(entries, 3, 'seed-two')).not.toEqual(a);
    });

    test('a winner cannot win twice in one draw, and asking for more winners than entrants returns everyone', () => {
        const entries = [{ userId: 1, entries: 10 }, { userId: 2, entries: 1 }];
        expect(engine.pickWinners(entries, 5, 'x').sort()).toEqual([1, 2]);
    });

    test('weighting favours more activity (large sample, fixed seeds)', () => {
        const entries = [{ userId: 1, entries: 9 }, { userId: 2, entries: 1 }];
        let heavy = 0;
        for (let i = 0; i < 400; i += 1) if (engine.pickWinners(entries, 1, `s${i}`)[0] === 1) heavy += 1;
        expect(heavy).toBeGreaterThan(300);
        expect(heavy).toBeLessThan(400);
    });

    test('a stored draw can be re-run and checked', () => {
        const seed = 'abc123';
        const entries = [1, 2, 3, 4].map((id) => ({ userId: id, orders: id, entries: id }));
        const winners = engine.pickWinners(entries, 2, seed).map((userId) => ({ userId }));
        const draw = { seed, seedCommitment: engine.sha256Hex(seed), entries, winners };
        expect(engine.verifyDraw(draw)).toEqual({ commitmentOk: true, winnersOk: true });
        expect(engine.verifyDraw({ ...draw, winners: [{ userId: 99 }, { userId: 98 }] }).winnersOk).toBe(false);
        expect(engine.verifyDraw({ ...draw, seedCommitment: 'nope' }).commitmentOk).toBe(false);
    });
});
