// services/support/shifts.js — who is on, and when someone is next on.
//
// Shifts repeat weekly in Ghana time, which is UTC all year, so the arithmetic
// here is plain UTC. A shift that ends at or before its start runs past
// midnight. Shifts may overlap or touch.
//
// "On now" and "off now" are a person's own switch over their shifts. It ends
// by itself: "off" when the shift they left is over, "on" after twelve hours.
'use strict';

const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;
const WEEK = 7 * DAY;
const DAY_MINUTES = 24 * 60;
const ON_BY_HAND_MS = 12 * 60 * MINUTE;

/** Midnight at the start of the week (Sunday) that holds `at`. */
function weekStart(at) {
    const midnight = Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate());
    return midnight - at.getUTCDay() * DAY;
}

/** Joined stretches of work around `at`, from the week before to the week after next. */
function stretches(shifts, at) {
    const first = weekStart(at) - WEEK;
    const spans = [];
    for (let week = 0; week < 4; week += 1) {
        for (const { day, startMinute, endMinute } of shifts || []) {
            const start = first + week * WEEK + day * DAY + startMinute * MINUTE;
            const length = (endMinute > startMinute ? endMinute : endMinute + DAY_MINUTES) - startMinute;
            spans.push([start, start + length * MINUTE]);
        }
    }
    spans.sort((a, b) => a[0] - b[0]);
    const joined = [];
    for (const [start, end] of spans) {
        const last = joined[joined.length - 1];
        if (last && start <= last[1]) last[1] = Math.max(last[1], end);
        else joined.push([start, end]);
    }
    return joined;
}

const stretchAt = (shifts, at) => stretches(shifts, at).find(([start, end]) => start <= at.getTime() && at.getTime() < end) || null;

const inShift = (shifts, at) => Boolean(stretchAt(shifts, at));

/** The switch while it still counts: true, false, or null when shifts decide. */
function switchOf(agent, now) {
    const counts = typeof agent.switchedOn === 'boolean' && agent.switchedUntil && agent.switchedUntil > now;
    return counts ? agent.switchedOn : null;
}

const isOn = (agent, now) => switchOf(agent, now) ?? inShift(agent.shifts, now);

/** What to store when someone says "on now" or "off now". Null means their shifts decide. */
function switchTo(on, shifts, now) {
    const stretch = stretchAt(shifts, now);
    if (on && !stretch) return { switchedOn: true, switchedUntil: new Date(now.getTime() + ON_BY_HAND_MS) };
    if (!on && stretch) return { switchedOn: false, switchedUntil: new Date(stretch[1]) };
    return { switchedOn: null, switchedUntil: null };
}

/** When this person's present time on ends; null while they are off. */
function onUntil(agent, now) {
    if (!isOn(agent, now)) return null;
    const until = switchOf(agent, now) ? agent.switchedUntil : now;
    const stretch = stretchAt(agent.shifts, until);
    return stretch ? new Date(stretch[1]) : until;
}

/** The first moment from now when any of these people is on, or null when nothing says. */
function nextOnAt(agents, now) {
    const starts = agents.map((agent) => {
        const switched = switchOf(agent, now);
        if (switched ?? inShift(agent.shifts, now)) return now.getTime();
        const from = switched === false ? agent.switchedUntil : now;
        if (inShift(agent.shifts, from)) return from.getTime();
        const next = stretches(agent.shifts, from).find(([start]) => start > from.getTime());
        return next ? next[0] : Infinity;
    });
    const first = Math.min(...starts, Infinity);
    return Number.isFinite(first) ? new Date(first) : null;
}

module.exports = { DAY_MINUTES, inShift, isOn, switchOf, switchTo, onUntil, nextOnAt };
