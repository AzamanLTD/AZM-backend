// services/storeRewards/engine.js
// =============================================================================
// Store rewards: the pure rules engine. No database, no clock of its own:
// every function takes what it needs (including `now`), so a test never
// depends on today's date or weekday.
//
// What it does:
//   - cedi amounts as whole pesewas (no floats anywhere near money);
//   - the business's own calendar: day and week (Monday to Sunday) in its
//     timezone, and where a week starts and ends as an instant;
//   - progress from a customer's PAID orders: order count, spend, streak;
//   - how many rewards a rule has earned so far (cycles);
//   - the weekly draw: entries and a seeded, repeatable pick.
// =============================================================================
'use strict';

const crypto = require('crypto');

// ── Cedi as pesewas ─────────────────────────────────────────────────────────
/** "12.5" | 12.5 | Decimal -> 1250. null/''/garbage -> null (unknown, never 0). */
function toPesewas(value) {
    if (value === null || value === undefined || value === '') return null;
    const text = String(value).trim();
    const m = /^(\d{1,12})(?:\.(\d{1,8}))?$/.exec(text);
    if (!m) return null;
    const frac = (m[2] || '').padEnd(2, '0');
    // Sub-pesewa digits are dropped (the till refuses them before the write).
    return Number(m[1]) * 100 + Number(frac.slice(0, 2));
}

/** 1250 -> "12.50". null -> null. */
function fromPesewas(pesewas) {
    if (pesewas === null || pesewas === undefined) return null;
    const n = Math.round(pesewas);
    return `${Math.floor(n / 100)}.${String(n % 100).padStart(2, '0')}`;
}

// ── The business's calendar ─────────────────────────────────────────────────
const DAY_MS = 86400000;

function isValidTimezone(tz) {
    try {
        new Intl.DateTimeFormat('en-US', { timeZone: tz });
        return typeof tz === 'string' && tz.length > 0;
    } catch (_) {
        return false;
    }
}

function zonedFields(instant, tz) {
    const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: tz, hourCycle: 'h23',
        year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
    }).formatToParts(new Date(instant));
    const f = {};
    for (const p of parts) f[p.type] = Number(p.value);
    return f;
}

/** The local date of an instant as "YYYY-MM-DD". */
function localDateKey(instant, tz) {
    const f = zonedFields(instant, tz);
    return `${String(f.year).padStart(4, '0')}-${String(f.month).padStart(2, '0')}-${String(f.day).padStart(2, '0')}`;
}

/** Whole days since 1970-01-01 of a "YYYY-MM-DD" key. */
function dayIndexOfKey(key) {
    const [y, m, d] = key.split('-').map(Number);
    return Math.floor(Date.UTC(y, m - 1, d) / DAY_MS);
}

function keyOfDayIndex(index) {
    return new Date(index * DAY_MS).toISOString().slice(0, 10);
}

/** Weeks run Monday to Sunday. 1970-01-01 was a Thursday, so day 4 is a Monday. */
function weekIndexOfDayIndex(dayIndex) {
    return Math.floor((dayIndex + 3) / 7);
}

function mondayKeyOfWeekIndex(weekIndex) {
    return keyOfDayIndex(weekIndex * 7 - 3);
}

/** The index of the day or week an instant falls in, for unit 'DAY' | 'WEEK'. */
function periodIndex(instant, unit, tz) {
    const day = dayIndexOfKey(localDateKey(instant, tz));
    return unit === 'DAY' ? day : weekIndexOfDayIndex(day);
}

/** The instant a local calendar day starts at in `tz` ("YYYY-MM-DD" -> Date). */
function startOfLocalDay(key, tz) {
    const [y, m, d] = key.split('-').map(Number);
    let guess = Date.UTC(y, m - 1, d);
    // Two passes settle a zone whose offset changes on that very day.
    for (let i = 0; i < 2; i += 1) {
        const f = zonedFields(guess, tz);
        const asIfUtc = Date.UTC(f.year, f.month - 1, f.day, f.hour, f.minute, f.second);
        const offset = asIfUtc - Math.floor(guess / 1000) * 1000;
        guess = Date.UTC(y, m - 1, d) - offset;
    }
    return new Date(guess);
}

/** Monday key of the week an instant falls in. */
function weekKeyOf(instant, tz) {
    return mondayKeyOfWeekIndex(periodIndex(instant, 'WEEK', tz));
}

/** [start, end) of the week that begins on the Monday `weekKey`. */
function weekBounds(weekKey, tz) {
    const monday = dayIndexOfKey(weekKey);
    return { start: startOfLocalDay(weekKey, tz), end: startOfLocalDay(keyOfDayIndex(monday + 7), tz) };
}

/** The Monday key of the last week that has fully ended by `now`. */
function lastClosedWeekKey(now, tz) {
    return mondayKeyOfWeekIndex(periodIndex(now, 'WEEK', tz) - 1);
}

function isMondayKey(key) {
    return /^\d{4}-\d{2}-\d{2}$/.test(key) && keyOfDayIndex(dayIndexOfKey(key)) === key && (dayIndexOfKey(key) + 3) % 7 === 0;
}

// ── Progress from paid orders ───────────────────────────────────────────────
/**
 * Orders are { id, createdAt, amountPesewas } and are already the qualifying
 * ones (paid, big enough, from the customer). `amountPesewas` is null when the
 * order has no known cedi amount.
 */
function countOrders(orders) {
    return orders.length;
}

/** Spend in pesewas, or null if any order has an unknown amount. */
function sumSpend(orders) {
    let total = 0;
    for (const o of orders) {
        if (o.amountPesewas === null || o.amountPesewas === undefined) return null;
        total += o.amountPesewas;
    }
    return total;
}

/**
 * Runs of consecutive periods with at least one order. A run survives up to
 * `grace` empty periods between two active ones. Returns the runs oldest
 * first: { startIndex, endIndex, length } where length counts ACTIVE periods.
 */
function streakRuns(orders, unit, grace, tz) {
    const active = [...new Set(orders.map((o) => periodIndex(o.createdAt, unit, tz)))].sort((a, b) => a - b);
    const runs = [];
    for (const idx of active) {
        const last = runs[runs.length - 1];
        if (last && idx - last.endIndex - 1 <= grace) {
            last.endIndex = idx;
            last.length += 1;
        } else {
            runs.push({ startIndex: idx, endIndex: idx, length: 1 });
        }
    }
    return runs;
}

/** The streak as of `now`: current (0 when broken, a known 0) and longest. */
function streakSummary(orders, unit, grace, tz, now) {
    const runs = streakRuns(orders, unit, grace, tz);
    if (!runs.length) return { current: 0, longest: 0, runs };
    const nowIndex = periodIndex(now, unit, tz);
    const last = runs[runs.length - 1];
    const alive = nowIndex - last.endIndex - 1 <= grace;
    return { current: alive ? last.length : 0, longest: Math.max(...runs.map((r) => r.length)), runs };
}

/**
 * What a rule has earned. Each item is one reward the rule has earned so far,
 * with the key that makes issuing it happen once. Order is oldest first.
 *   rule: { id, kind, threshold, thresholdCedi (string|null), streakUnit, graceUnits, repeatable }
 */
function earnedCycles(rule, orders, tz) {
    if (rule.kind === 'ORDER_COUNT') {
        if (!(rule.threshold > 0)) return [];
        const n = Math.floor(countOrders(orders) / rule.threshold);
        return range(rule.repeatable ? n : Math.min(n, 1)).map((k) => ({ key: `rule:${rule.id}:count:${k}` }));
    }
    if (rule.kind === 'SPEND_CEDI') {
        const step = toPesewas(rule.thresholdCedi);
        const spend = sumSpend(orders);
        if (!step || spend === null) return [];
        const n = Math.floor(spend / step);
        return range(rule.repeatable ? n : Math.min(n, 1)).map((k) => ({ key: `rule:${rule.id}:spend:${k}` }));
    }
    if (rule.kind === 'ORDER_STREAK') {
        if (!(rule.threshold > 0)) return [];
        const out = [];
        for (const run of streakRuns(orders, rule.streakUnit, rule.graceUnits, tz)) {
            const n = Math.floor(run.length / rule.threshold);
            for (let k = 1; k <= n; k += 1) out.push({ key: `rule:${rule.id}:streak:${run.startIndex}:${k}` });
        }
        return rule.repeatable ? out : out.slice(0, 1);
    }
    return [];
}

function range(n) {
    return Array.from({ length: n }, (_, i) => i + 1);
}

/**
 * The customer's place on one rule: current and target, in the rule's own
 * unit, and what is left. Unknown (null) when it cannot be known.
 */
function ruleProgress(rule, orders, tz, now) {
    if (rule.kind === 'ORDER_COUNT') {
        const have = countOrders(orders);
        const into = rule.threshold > 0 ? have % rule.threshold : null;
        return { unit: 'orders', current: into, target: rule.threshold, remaining: into === null ? null : rule.threshold - into, streak: null };
    }
    if (rule.kind === 'SPEND_CEDI') {
        const step = toPesewas(rule.thresholdCedi);
        const spend = sumSpend(orders);
        if (!step || spend === null) return { unit: 'cedi', current: null, target: fromPesewas(step), remaining: null, streak: null };
        const into = spend % step;
        return { unit: 'cedi', current: fromPesewas(into), target: fromPesewas(step), remaining: fromPesewas(step - into), streak: null };
    }
    if (rule.kind === 'ORDER_STREAK') {
        const s = streakSummary(orders, rule.streakUnit, rule.graceUnits, tz, now);
        const into = rule.threshold > 0 ? s.current % rule.threshold : null;
        return {
            unit: rule.streakUnit === 'DAY' ? 'days' : 'weeks',
            current: s.current,
            target: rule.threshold,
            remaining: into === null ? null : rule.threshold - into,
            streak: { current: s.current, longest: s.longest },
        };
    }
    return { unit: null, current: null, target: null, remaining: null, streak: null };
}

// ── The discount a voucher gives on a given order ───────────────────────────
/**
 * reward: { type, percentOff, amountOffCedi, minSpendCedi, bundlePriceCedi }.
 * Returns pesewas off, 0 when the order is too small (a known answer), or
 * null when it cannot be worked out (no order amount, or a free item).
 */
function discountFor(reward, orderAmountPesewas, maxOffPesewas) {
    if (orderAmountPesewas === null || orderAmountPesewas === undefined) return null;
    const minSpend = toPesewas(reward.minSpendCedi);
    if (minSpend && orderAmountPesewas < minSpend) return 0;
    let off = null;
    if (reward.type === 'DISCOUNT_PERCENT') {
        const bp = Math.round(Number(reward.percentOff) * 100); // percent to basis points, exact for 2dp
        off = Math.floor((orderAmountPesewas * bp) / 10000);
    } else if (reward.type === 'DISCOUNT_FIXED' || reward.type === 'BUNDLE') {
        off = toPesewas(reward.amountOffCedi);
    }
    if (off === null) return null;
    if (maxOffPesewas !== null && maxOffPesewas !== undefined) off = Math.min(off, maxOffPesewas);
    return Math.min(off, orderAmountPesewas);
}

// ── The weekly draw ─────────────────────────────────────────────────────────
const DRAW_ALGORITHM = 'sha256-weighted-v1';

function sha256Hex(text) {
    return crypto.createHash('sha256').update(text).digest('hex');
}

/**
 * Entries per customer from their orders in the week: one per qualifying
 * order, capped. `orderCounts` is { userId: count }. Heavy users cannot own
 * the draw: the cap is the platform's, not the business's.
 */
function drawEntriesFromCounts(orderCounts, cap) {
    return Object.entries(orderCounts)
        .map(([userId, count]) => ({ userId: Number(userId), orders: count, entries: Math.min(count, cap) }))
        .filter((e) => e.entries > 0)
        .sort((a, b) => a.userId - b.userId);
}

/** A repeatable number below `limit`, from the seed and a step. */
function seededBelow(seed, step, limit) {
    const digest = crypto.createHash('sha256').update(`${seed}:${step}`).digest();
    return Number(digest.readBigUInt64BE(0) % BigInt(limit));
}

/**
 * Pick `count` winners without replacement, weighted by entries. The same
 * seed and the same entries always give the same winners, which is what lets
 * an admin or an auditor re-run a draw. Entries must be sorted by userId.
 */
function pickWinners(entries, count, seed) {
    const pool = entries.map((e) => ({ userId: e.userId, entries: e.entries }));
    const winners = [];
    for (let step = 0; step < count && pool.length; step += 1) {
        const total = pool.reduce((sum, e) => sum + e.entries, 0);
        let r = seededBelow(seed, step, total);
        let chosen = 0;
        for (let i = 0; i < pool.length; i += 1) {
            if (r < pool[i].entries) { chosen = i; break; }
            r -= pool[i].entries;
        }
        winners.push(pool[chosen].userId);
        pool.splice(chosen, 1);
    }
    return winners;
}

/** Re-run a stored draw: do its seed, entries and winners agree? */
function verifyDraw(draw) {
    const entries = (draw.entries || []).filter((e) => !e.excluded);
    const winnerCount = (draw.winners || []).length;
    const again = pickWinners(entries, winnerCount, draw.seed);
    const same = again.length === winnerCount && again.every((id, i) => id === draw.winners[i].userId);
    return { commitmentOk: sha256Hex(draw.seed) === draw.seedCommitment, winnersOk: same };
}

module.exports = {
    toPesewas, fromPesewas,
    isValidTimezone, localDateKey, periodIndex, weekKeyOf, weekBounds, lastClosedWeekKey, isMondayKey, startOfLocalDay,
    dayIndexOfKey, keyOfDayIndex, mondayKeyOfWeekIndex, weekIndexOfDayIndex,
    countOrders, sumSpend, streakRuns, streakSummary, earnedCycles, ruleProgress, discountFor,
    DRAW_ALGORITHM, sha256Hex, drawEntriesFromCounts, pickWinners, verifyDraw,
};
