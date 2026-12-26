// services/activity/record.js
// =============================================================================
// What was done with an account, and which doors refused somebody.
//
//   SIGN_IN   an account was opened      SIGN_OUT  it was closed on one device
//   DID       something was changed      REFUSED   the server said no
//
// Written once for the whole server, from the request itself, so no page can
// forget it. Kept: which door (never the address with its numbers and names
// filled in), the answer's number and code, where from, with what, and when.
// Never kept: what was sent, what was answered, words, pictures, PINs, codes or
// what was searched for. Reading is not kept, only that a door refused it.
//
// The same thing again within a few seconds is one row with a count. Rows are
// written together every few seconds, after the answer has gone, so nobody
// waits for this. They are kept for 30 days.
// =============================================================================
'use strict';

const logger = require('../../src/config/logger');

const KEEP_DAYS = 30;
const EVERY_MS = 10 * 1000;
// One address knocking at thousands of doors must not fill the table: after
// this many different ones in one round the rest are counted together.
const MAX_WAITING = 2000;
const MAX_FROM_ONE_ADDRESS = 60;

// Sent by the app itself, not by the person: nothing anybody did.
const BY_ITSELF = new RegExp(`^[A-Z]+ /api/(?:${[
    'auth/(?:refresh|fcm-token|admin-session|business-session)',
    'client-errors?', 'presence/.*', 'marketplace/(?:signals|seen|browse).*', 'recommendation-feedback.*',
    'notifications/(?:.*/)?(?:read|seen|read-all)', '(?:friends|group-chats|conversations|business)/.*/(?:read|typing|seen|delivered)',
    'stories/:[^/]+/view',
].join('|')})$`);
// An ordinary step of signing in or proving who one is, not a refusal.
const ORDINARY_CODES = new Set(['TOKEN_EXPIRED', 'TOKEN_STALE', 'REFRESH_INVALID', 'SSO_TOTP_REQUIRED', 'ADMIN_PROOF_REQUIRED', 'STEP_UP_REQUIRED', 'TOTP_REQUIRED']);
const REFUSALS = new Set([401, 403, 404, 423, 429]);
const SIGN_OUT = /\/auth\/(?:(admin|business)-session\/)?logout$/;
const COOKIES = { admin: 'azm_admin_refresh', business: 'azm_business_refresh' };

const WORD = /^[a-z][a-z-]{0,30}$/i;
/** An address without the numbers, names and codes that were filled in. */
const masked = (path) => path.split('?')[0].split('/').slice(0, 8)
    .map((part) => (part === '' || WORD.test(part) || part.startsWith('.') ? part.slice(0, 40) : ':id')).join('/');

/** "POST /api/friends/:id", as the server's own list of doors names it. */
function doorOf(req) {
    const known = typeof req.route?.path === 'string' ? `${req.baseUrl || ''}${req.route.path === '/' ? '' : req.route.path}` : null;
    // The part before the last router is filled in by Express, so it is masked too.
    const path = known
        ? known.split('/').map((part) => (part.startsWith(':') || WORD.test(part) || part === '' ? part : ':id')).join('/')
        : masked(req.originalUrl || req.url || '');
    return `${req.method} ${path}`.slice(0, 160);
}

const waiting = new Map();
let store = null;
let timer = null;

function keep(event) {
    const { userId = null, kind, door, status, code = null, address = null, device = null } = event;
    const key = [userId, kind, door, status, code, address, device].join('|');
    const at = new Date();
    const same = waiting.get(key);
    if (same) { same.times += 1; same.at = at; return; }
    if (kind === 'REFUSED') {
        let fromHere = 0;
        for (const e of waiting.values()) if (e.kind === 'REFUSED' && e.address === address) fromHere += 1;
        if (fromHere >= MAX_FROM_ONE_ADDRESS && door !== 'many doors') { keep({ userId, kind, door: 'many doors', status, address, device }); return; }
    }
    if (waiting.size >= MAX_WAITING) return;
    waiting.set(key, { userId, kind, door, status, code, address, device, times: 1, firstAt: at, at });
}

/** Writes what is waiting. Never throws: a lost row must not break anything. */
async function flush(prisma = store) {
    if (!prisma || waiting.size === 0) return 0;
    const rows = [...waiting.values()];
    waiting.clear();
    try {
        await prisma.accountEvent.createMany({ data: rows });
        return rows.length;
    } catch (err) {
        logger.error({ err, rows: rows.length }, '[activity] events were not written');
        return 0;
    }
}

/** Who a sign-out was for: read from the sign-in it ended. */
async function signedOut(req, seen) {
    const portal = SIGN_OUT.exec(seen.door)?.[1];
    const cookie = portal && new RegExp(`(?:^|;\\s*)${COOKIES[portal]}=([^;]+)`).exec(req.headers.cookie || '')?.[1];
    const token = portal ? cookie && decodeURIComponent(cookie) : req.body?.refreshToken;
    if (typeof token !== 'string' || !token) return;
    const row = await store.refreshToken.findUnique({ where: { id: token }, select: { userId: true } });
    if (row) keep({ ...seen, userId: row.userId, kind: 'SIGN_OUT' });
}

function look(req, res, answer) {
    const status = res.statusCode;
    const seen = {
        door: doorOf(req), status, address: String(req.ip || '').replace(/^::ffff:/, '').slice(0, 64) || null,
        device: String(req.headers['user-agent'] || '').slice(0, 200) || null,
    };
    if (BY_ITSELF.test(seen.door) && !REFUSALS.has(status)) return undefined;
    const userId = Number.isInteger(req.user?.id) ? req.user.id : null;
    if (REFUSALS.has(status)) {
        if (ORDINARY_CODES.has(answer.code)) return undefined;
        // Somebody tried this person's account and did not get in.
        const tried = Number.isInteger(req.triedAccount) ? req.triedAccount : null;
        return keep({ ...seen, userId: userId ?? tried, kind: 'REFUSED', code: answer.code });
    }
    if (status >= 400 || ['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return undefined;
    if (SIGN_OUT.test(seen.door)) return signedOut(req, seen);
    if (/^POST \/api\/auth\//.test(seen.door) && answer.userId) return keep({ ...seen, userId: answer.userId, kind: 'SIGN_IN' });
    return userId === null ? undefined : keep({ ...seen, userId, kind: 'DID' });
}

/** The middleware, ahead of every route. */
function recorder(req, res, next) {
    if (!store) return next();
    const answer = {};
    const { json } = res;
    res.json = function answered(body) {
        if (body && typeof body === 'object') {
            if (typeof body.code === 'string') answer.code = body.code.slice(0, 60);
            // An answer that opens a session names the account it opened.
            if ((body.accessToken || body.token) && Number.isInteger(body.user?.id)) answer.userId = body.user.id;
        }
        return json.call(this, body);
    };
    res.on('finish', () => {
        Promise.resolve().then(() => look(req, res, answer)).catch((err) => logger.error({ err }, '[activity] a request was not recorded'));
    });
    return next();
}

/** From here on events are written to this database. */
function start(prisma, { every = EVERY_MS } = {}) {
    store = prisma;
    clearInterval(timer);
    timer = every ? setInterval(() => { void flush(); }, every) : null;
    timer?.unref?.();
}
function stop() {
    clearInterval(timer);
    timer = null;
    store = null;
    waiting.clear();
}

/** What is older than 30 days goes. */
const forgetOld = (prisma, now = new Date()) => prisma.accountEvent.deleteMany({
    where: { at: { lt: new Date(now.getTime() - KEEP_DAYS * 24 * 60 * 60 * 1000) } },
});

module.exports = { recorder, start, stop, flush, forgetOld, doorOf, KEEP_DAYS };
