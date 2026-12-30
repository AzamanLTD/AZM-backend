'use strict';

const { randomUUID } = require('node:crypto');
const { isIP } = require('node:net');
const { audit } = require('../../utils/audit');

const WINDOW_SECONDS = 900;
const emptyCounts = () => ({
  ok: 0, slow: 0, server_error: 0, rate_limited: 0,
  denied: 0, invalid_json: 0, rejected: 0, interrupted: 0,
});
const METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD']);
const AREAS = [
  [/^\/api\/auth\/admin-session(?:\/|$)/i, 'Admin sign-in'],
  [/^\/api\/auth\/business-session(?:\/|$)/i, 'Business sign-in'],
  [/^\/api\/auth(?:\/|$)/i, 'Accounts'],
  [/^\/api\/admin(?:\/|$)/i, 'Administration'],
  [/^\/api\/(?:marketplace|shop|stay|ride|fuel|eat)(?:\/|$)/i, 'Marketplace'],
  [/^\/api\/(?:payments?|payment-requests|external-payments|transfers|wallet)(?:\/|$)/i, 'Payments'],
  [/^\/api\/business-os(?:\/|$)/i, 'Business operations'],
  [/^\/api\/(?:business|businesses)(?:\/|$)/i, 'Businesses'],
  [/^\/api\/(?:friends|conversations|group-chats|messages|direct-messages|chat-upload|chat)(?:\/|$)/i, 'Messaging'],
];
const SUMMARY = /^\/api\/admin\/system-health\/(overview|attention)\/?$/i;
const OMIT = /^\/(?:healthz?|readyz|app-version|api\/admin\/system-health(?:\/.*)?)\/?$/i;

function classify(status, durationMs, invalidJson) {
  if (status === null) return 'interrupted';
  if (status >= 500) return 'server_error';
  if (status === 429) return 'rate_limited';
  if (status === 401 || status === 403) return 'denied';
  if (status === 400 && invalidJson) return 'invalid_json';
  if (status >= 400) return 'rejected';
  return durationMs >= 1500 ? 'slow' : 'ok';
}

function addressOf(ip) {
  if (typeof ip !== 'string' || ip.length > 45 || ip.includes('%') || !isIP(ip)) return null;
  return /^::ffff:/i.test(ip) && isIP(ip.slice(7)) === 4 ? ip.slice(7) : ip;
}

// A short sample per process. Keep a separate allowance for issues so ordinary
// traffic cannot immediately bury them. No request object survives the response.
function createRecentRequests(now = Date.now) {
  // A burst must not look like just 50 failures after the detailed rows
  // rotate out. Buckets contain counts only, with no request or IP fields.
  const started = now();
  const buckets = new Array(WINDOW_SECONDS);
  function count(time, signal) {
    const second = Math.floor(time / 1000);
    const index = second % WINDOW_SECONDS;
    if (buckets[index]?.second !== second) buckets[index] = { second, counts: emptyCounts() };
    buckets[index].counts[signal]++;
  }
  function summary(time) {
    const last = Math.floor(time / 1000);
    const first = last - WINDOW_SECONDS + 1;
    const counts = emptyCounts();
    for (const bucket of buckets) {
      if (!bucket || bucket.second < first || bucket.second > last) continue;
      for (const key of Object.keys(counts)) counts[key] += bucket.counts[key];
    }
    return { since: new Date(Math.max(started, first * 1000)).toISOString(),
      until: new Date(time).toISOString(), counts };
  }
  const issues = [];
  const normal = [];
  function prune(at) {
    for (const list of [issues, normal]) {
      while (list.length && list[0].time <= at - WINDOW_SECONDS * 1000) list.shift();
    }
  }

  // One unreferenced timeout per active window also discards addresses on
  // an idle process. Reads enforce the deadline even if the timer runs late.
  let expiry;
  function expireWhenIdle() {
    if (expiry || (!issues.length && !normal.length)) return;
    const oldest = Math.min(issues[0]?.time ?? Infinity, normal[0]?.time ?? Infinity);
    expiry = setTimeout(() => {
      expiry = null;
      prune(now());
      expireWhenIdle();
    }, Math.max(1, oldest + WINDOW_SECONDS * 1000 - now()));
    expiry.unref?.();
  }

  function observe(req, res, next) {
    const path = req.path?.replace(/^\/api\/v[0-9]+(?=\/)/i, '/api');
    if (!path || req.method === 'OPTIONS') return next();
    // Healthy dashboard polls and the request viewer itself should not
    // crowd out customer activity. Keep failures of the two summaries
    // visible without retaining the address of the person monitoring them.
    const summaryRead = req.method === 'GET' && SUMMARY.exec(path)?.[1].toLowerCase();
    if (!summaryRead && OMIT.test(path)) return next();
    const start = now();
    const method = METHODS.has(req.method) ? req.method : 'OTHER';
    const area = summaryRead
      ? (summaryRead === 'overview' ? 'System overview' : 'Admin queues')
      : AREAS.find(([pattern]) => pattern.test(path))?.[1] || 'Other';
    const address = summaryRead ? null : addressOf(req.ip);
    function record() {
      res.removeListener('finish', record);
      res.removeListener('close', record);
      const time = now();
      const durationMs = Math.max(0, time - start);
      const status = res.writableFinished ? res.statusCode : null;
      const signal = classify(status, durationMs, res.locals.invalidJson === true);
      if (summaryRead && signal === 'ok') return;
      prune(time);
      count(time, signal);
      const list = signal === 'ok' ? normal : issues;
      if (list.length >= (signal === 'ok' ? 30 : 50)) list.shift();
      list.push({ time, address, event: {
        id: randomUUID(), at: new Date(time).toISOString(), method, area, status, durationMs, signal,
      } });
      expireWhenIdle();
    }
    res.once('finish', record);
    res.once('close', record);
    return next();
  }

  function allowed(req, res) {
    res.set('Cache-Control', 'private, no-store');
    if (req.effectiveAdminRole === 'SUPER_ADMIN' && req.user?.id) return true;
    res.status(403).json({ success: false, message: 'Super administrator access required.' });
    return false;
  }

  function getRequests(req, res) {
    if (!allowed(req, res)) return;
    const time = now();
    prune(time);
    const events = issues.concat(normal).sort((a, b) => b.time - a.time).map(row => row.event);
    return res.json({ success: true, data: { windowSeconds: WINDOW_SECONDS, summary: summary(time), events } });
  }

  async function getAddress(req, res) {
    if (!allowed(req, res)) return;
    prune(now());
    const match = row => row.event.id === req.params.id;
    const row = issues.find(match) || normal.find(match);
    const expired = () => res.status(404).json({ success: false, message: 'Request no longer available.' });
    if (!row) return expired();
    if (row.address) {
      // The audit trail records who looked and when, never the address.
      const logged = await audit(req.app.get('prisma'), {
        actorId: req.user.id, action: 'VIEW_REQUEST_ADDRESS',
        targetType: 'REQUEST', targetId: row.event.id,
      });
      if (!logged) return res.status(503).json({ success: false, message: 'Audit unavailable.' });
      if (now() - row.time >= WINDOW_SECONDS * 1000) return expired();
    }
    return res.json({ success: true, data: { address: row.address } });
  }
  return { observe, getRequests, getAddress };
}

module.exports = { ...createRecentRequests(), createRecentRequests };
