'use strict';
// =============================================================================
// What each background job last did, as seen by THIS server process.
//
// The scheduler wraps every handler with track(), so a run is recorded the same
// way in distributed and in single-instance mode. Kept in memory only: a
// restart starts the record again, and with several instances each one knows
// its own runs. A handler that catches its own error counts as having run.
// Recording never changes what the handler returns or throws.
// =============================================================================
const { safeError } = require('./safeError');

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const GRACE = MINUTE;            // on top of two missed turns
const LONG_RUN = 15 * MINUTE;    // still running after this (or two turns) is not normal

/**
 * How often a job is meant to run, in milliseconds, or null when the pattern is
 * not one this understands. A job with a null cadence is never called late.
 * @param {string|number} expr a millisecond interval or a 5-field cron pattern
 */
function cadenceMs(expr) {
    const text = String(expr).trim();
    if (/^\d+$/.test(text)) return Number(text) > 0 ? Number(text) : null;
    const parts = text.split(/\s+/);
    if (parts.length !== 5) return null;
    const [minute, hour, day, month, weekday] = parts;
    const fixed = (value) => /^\d+$/.test(value);
    if (day !== '*' || month !== '*') return null;
    const every = /^\*\/(\d+)$/.exec(minute);
    if (hour === '*' && weekday === '*') {
        if (minute === '*') return MINUTE;
        if (every && Number(every[1]) > 0) return Number(every[1]) * MINUTE;
        return fixed(minute) ? HOUR : null;
    }
    if (!fixed(minute) || !fixed(hour)) return null;
    if (weekday === '*') return DAY;
    return fixed(weekday) ? 7 * DAY : null;
}

const iso = (ms) => (ms === null ? null : new Date(ms).toISOString());

function createJobRuns(now = Date.now) {
    /** @type {Map<string, any>} */
    const records = new Map();

    function track(name, cronExpr, handler) {
        const record = {
            cadence: cadenceMs(cronExpr), registeredAt: now(), running: 0, startedAt: null, finishedAt: null,
            successAt: null, failureAt: null, durationMillis: null, runs: 0, failures: 0, lastError: null,
        };
        records.set(name, record);
        return async (...args) => {
            const startedAt = now();
            record.running += 1;
            record.runs += 1;
            record.startedAt = startedAt;
            try {
                const result = await handler(...args);
                record.successAt = now();
                return result;
            } catch (err) {
                record.failures += 1;
                record.failureAt = now();
                record.lastError = safeError(err);
                throw err;
            } finally {
                record.running -= 1;
                record.finishedAt = now();
                record.durationMillis = record.finishedAt - startedAt;
            }
        };
    }

    function stateOf(record, scheduling, time) {
        if (!scheduling) return 'off';
        const allowed = record.cadence === null ? null : 2 * record.cadence + GRACE;
        if (record.running > 0) {
            return time - record.startedAt > Math.max(LONG_RUN, allowed || 0) ? 'late' : 'running';
        }
        if (allowed !== null && time - (record.finishedAt ?? record.registeredAt) > allowed) return 'late';
        if (record.failureAt !== null && record.failureAt >= (record.successAt ?? 0)) return 'failed';
        return record.runs === 0 ? 'waiting' : 'ok';
    }

    /** @param {{ scheduling: boolean }} options is anything being scheduled in this mode */
    function list({ scheduling }) {
        const time = now();
        return [...records].map(([name, record]) => ({
            name,
            state: stateOf(record, scheduling, time),
            everyMillis: record.cadence,
            lastStartedAt: iso(record.startedAt),
            lastFinishedAt: iso(record.finishedAt),
            lastSuccessAt: iso(record.successAt),
            lastFailureAt: iso(record.failureAt),
            lastDurationMillis: record.durationMillis,
            runs: record.runs,
            failures: record.failures,
            lastError: record.lastError,
        }));
    }

    return { track, list };
}

module.exports = { createJobRuns, cadenceMs };
