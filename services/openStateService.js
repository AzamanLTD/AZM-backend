'use strict';

// =============================================================================
// Is a branch open right now?
//
// 'open' | 'closed' | 'unknown', from the branch's weekly hours
// (operatingHours: { mon: "8:00-22:00", ... }) and today's holiday or special
// hours (BusinessLocationHoursException), on Ghana's clock (Africa/Accra).
//
// Rules, the same as the app's lib/utils/business_hours.dart:
//   - a window that ends before it starts runs past midnight, so the early
//     hours of today can still belong to yesterday's window;
//   - a day written as 'closed' is closed;
//   - hours that are missing or cannot be read give 'unknown', never a guess.
// Today's exception replaces today's weekly hours. A closed yesterday has no
// late window to run over.
// =============================================================================

const { accraNow } = require('./storeClosureService');

const DAY_KEYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const DAY_MS = 24 * 60 * 60 * 1000;

const minutes = (text) => {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(text ?? '').trim());
  if (!m) return null;
  const h = Number(m[1]); const mm = Number(m[2]);
  return h > 24 || mm > 59 ? null : h * 60 + mm;
};

const windowOf = (range) => {
  const parts = typeof range === 'string' ? range.split('-') : [];
  if (parts.length !== 2) return null;
  const open = minutes(parts[0]); const close = minutes(parts[1]);
  return open === null || close === null ? null : { open, close };
};

// A day's window, { closed: true }, or null when nothing readable is recorded.
function dayWindow(operatingHours, exception, dayKey) {
  if (exception && exception.isClosed) return { closed: true };
  const text = operatingHours && operatingHours[dayKey];
  const weekly = typeof text === 'string' && text.trim().toLowerCase() === 'closed' ? { closed: true } : windowOf(text);
  if (!exception) return weekly;
  const open = minutes(exception.openTime); const close = minutes(exception.closeTime);
  if (open === null && close === null) return weekly;
  return { open: open ?? weekly?.open ?? 0, close: close ?? weekly?.close ?? 24 * 60 };
}

const isoDate = (d) => (d instanceof Date ? d.toISOString() : String(d)).slice(0, 10);

function openStateAt({ operatingHours, hoursExceptions = [] }, now = new Date()) {
  const { date, hhmm } = accraNow(now);
  const midnight = new Date(`${date}T00:00:00.000Z`);
  const yesterday = new Date(midnight.getTime() - DAY_MS);
  const exceptionOn = (day) => (hoursExceptions || []).find((e) => isoDate(e.date) === isoDate(day));
  const at = minutes(hhmm);

  const late = dayWindow(operatingHours, exceptionOn(yesterday), DAY_KEYS[yesterday.getUTCDay()]);
  if (late && !late.closed && late.close < late.open && at < late.close) return 'open';

  const today = dayWindow(operatingHours, exceptionOn(midnight), DAY_KEYS[midnight.getUTCDay()]);
  if (!today) return 'unknown';
  if (today.closed) return 'closed';
  const past = today.close < today.open;
  return at >= today.open && (past || at < today.close) ? 'open' : 'closed';
}

// ── What may be stored ───────────────────────────────────────────────────────
const wrongHours = (message) => Object.assign(new Error(message), { status: 400, code: 'HOURS_NOT_CLEAR' });
const clock = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;

// A week as a branch may keep it: { mon: 'closed' | 'HH:MM-HH:MM', ... }, days
// not said left out. All day is 00:00-24:00. Null takes the hours away.
function cleanWeek(week) {
  if (week === undefined || week === null) return null;
  if (typeof week !== 'object' || Array.isArray(week)) throw wrongHours('Say the hours for each day.');
  const out = {};
  for (const day of DAY_KEYS) {
    const said = week[day];
    if (said === undefined || said === null || said === '') continue;
    if (typeof said === 'string' && said.trim().toLowerCase() === 'closed') { out[day] = 'closed'; continue; }
    const w = windowOf(said);
    if (!w || w.open >= 24 * 60 || w.close > 24 * 60) throw wrongHours('Write opening hours like 08:00-22:00.');
    if (w.open === w.close) throw wrongHours('Opening and closing are the same time. For the whole day use 00:00-24:00.');
    out[day] = `${clock(w.open)}-${clock(w.close)}`;
  }
  return Object.keys(out).length ? out : null;
}

// One special day: { date (midnight UTC), isClosed, openTime, closeTime }.
function cleanSpecialDay({ date, isClosed, openTime, closeTime }) {
  const day = /^\d{4}-\d{2}-\d{2}/.test(String(date ?? '')) ? String(date).slice(0, 10) : null;
  const at = day ? new Date(`${day}T00:00:00.000Z`) : null;
  if (!at || Number.isNaN(at.getTime()) || at.toISOString().slice(0, 10) !== day) throw wrongHours('Say which day it is.');
  if (isClosed === true) return { date: at, isClosed: true, openTime: null, closeTime: null };
  const w = windowOf(`${openTime ?? ''}-${closeTime ?? ''}`);
  if (!w || w.open >= 24 * 60 || w.close > 24 * 60 || w.open === w.close) throw wrongHours('Say when you open and close on that day.');
  return { date: at, isClosed: false, openTime: clock(w.open), closeTime: clock(w.close) };
}

module.exports = { openStateAt, cleanWeek, cleanSpecialDay };
