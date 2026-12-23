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
  const weekly = windowOf(operatingHours && operatingHours[dayKey]);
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

module.exports = { openStateAt };
