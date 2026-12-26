// services/notificationChoices.js
// =============================================================================
// WHAT A PERSON WANTS TO BE TOLD ABOUT, and the one place that asks before a
// push leaves. Every sender pushes through pushTo / pushToUser here; a test
// fails when another file reaches the push service directly
// (__tests__/notification-choices.test.js).
//
// THE KINDS
//   messages  chats, group chats
//   friends   friend requests, groups, stories
//   orders    orders, stays, rides, tables
//   payments  payments, receipts, bills, savings, susu, trades
//   work      staff: shifts and being called to a table
//   news      news and offers
//   security  the account and what was decided about it. Always on.
// A notice that fits none is OTHER: no switch turns it off by itself, but the
// push switch and quiet hours apply.
//
// THE RULES
//   - A choice holds back the PUSH only. The stored notice, and the live event
//     to an open app, are never affected.
//   - Security is never held back, by a switch or by quiet hours.
//   - Whether a chat notice may show the message itself (messageText) is asked
//     here too. Off, it still says who wrote. On until somebody turns it off.
//   - Quiet hours are read in the person's own time zone. They never hold back
//     an order or a ride that is on its way, or a call to a waiter at work.
//
// ONE SAVED ANSWER, in User.notificationPrefs. Two older places are read so
// nobody loses an answer they gave: the older shape of that same field, and
// pushNotifications / chatNotifications in User.settingsPreferences. Both start
// as "on", so an "off" in either was chosen and wins until the next save. A save
// writes both places together, under a lock on the person's row, so two saves
// never wipe each other and an older app reads the same answer.
// =============================================================================
'use strict';

const logger = require('../src/config/logger');

const KINDS = Object.freeze(['messages', 'friends', 'orders', 'payments', 'work', 'news']);
const SECURITY = 'security';
const OTHER = 'other';

// Azaman's home market. Used until the phone has sent its own zone.
const DEFAULT_TIME_ZONE = 'Africa/Accra';
const DEFAULT_START = '22:00';
const DEFAULT_END = '07:00';

// The columns every sender reads to push to someone.
const PUSH_FIELDS = Object.freeze({ fcmToken: true, notificationPrefs: true, settingsPreferences: true });

// The switches of the older notification page, and the kind each one is now.
const OLD_CATEGORIES = Object.freeze({ chat: 'messages', social: 'friends', money: 'payments', vendor: 'orders', system: 'news' });

class NotificationChoiceError extends Error {
    constructor(message, code = 'INVALID_VALUE') {
        super(message);
        this.name = 'NotificationChoiceError';
        this.code = code;
        this.status = 400;
    }
}

const isObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const objectOf = (v) => (isObject(v) ? v : {});
const each = (fn) => Object.fromEntries(KINDS.map((k) => [k, fn(k)]));
const oldKeyOf = (kind) => Object.keys(OLD_CATEGORIES).find((k) => OLD_CATEGORIES[k] === kind);

// ── Reading ─────────────────────────────────────────────────────────────────

/** The person's choices, from whichever place holds them. */
function choicesOf(user) {
    const prefs = objectOf(user?.notificationPrefs);
    const settings = objectOf(user?.settingsPreferences);
    const quiet = {
        enabled: prefs.quietHoursEnabled === true,
        start: isTime(prefs.quietStart) ? prefs.quietStart : DEFAULT_START,
        end: isTime(prefs.quietEnd) ? prefs.quietEnd : DEFAULT_END,
        timeZone: isTimeZone(prefs.timeZone) ? prefs.timeZone : DEFAULT_TIME_ZONE,
    };
    if (isObject(prefs.kinds)) {
        const allow = objectOf(prefs.quietAllow);
        return {
            pushEnabled: prefs.pushEnabled !== false,
            messageText: prefs.messageText !== false,
            kinds: each((k) => prefs.kinds[k] !== false),
            quietHours: { ...quiet, allow: each((k) => allow[k] === true) },
        };
    }
    const categories = objectOf(prefs.categories);
    const bypass = objectOf(prefs.bypassQuiet);
    const kinds = each((k) => categories[oldKeyOf(k)] !== false);
    if (settings.chatNotifications === false) kinds.messages = false;
    return {
        pushEnabled: prefs.pushEnabled !== false && settings.pushNotifications !== false,
        messageText: prefs.messageText !== false,
        kinds,
        quietHours: { ...quiet, allow: each((k) => bypass[oldKeyOf(k)] === true) },
    };
}

/** The shape the older notification page reads and sends. */
function oldShapeOf(user) {
    const prefs = objectOf(user?.notificationPrefs);
    const c = choicesOf(user);
    const old = (values) => ({
        ...Object.fromEntries(Object.entries(OLD_CATEGORIES).map(([key, kind]) => [key, values[kind]])),
        // The account is always on, so neither of these can be turned off.
        security: true,
        admin: true,
    });
    return {
        pushEnabled: c.pushEnabled,
        inAppEnabled: prefs.inAppEnabled !== false,
        emailEnabled: prefs.emailEnabled === true,
        quietHoursEnabled: c.quietHours.enabled,
        quietStart: c.quietHours.start,
        quietEnd: c.quietHours.end,
        categories: old(c.kinds),
        bypassQuiet: old(c.quietHours.allow),
    };
}

// ── Saving ──────────────────────────────────────────────────────────────────

function isTime(v) {
    return typeof v === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(v);
}

function isTimeZone(v) {
    if (typeof v !== 'string' || !v || v.length > 60) return false;
    try {
        clockFor(v);
        return true;
    } catch (_) {
        return false;
    }
}

function readSwitches(value, name) {
    if (value === undefined) return {};
    if (!isObject(value)) throw new NotificationChoiceError(`${name} must be an object.`);
    for (const [key, on] of Object.entries(value)) {
        if (key === SECURITY) throw new NotificationChoiceError('Security notices are always on.', 'ALWAYS_ON');
        if (!KINDS.includes(key)) throw new NotificationChoiceError(`${name} can hold: ${KINDS.join(', ')}.`);
        if (typeof on !== 'boolean') throw new NotificationChoiceError(`${name}.${key} must be true or false.`);
    }
    return value;
}

/** Only the fields sent, checked. Throws NotificationChoiceError. */
function readChange(body) {
    if (!isObject(body)) throw new NotificationChoiceError('Send the choices to change.');
    const quiet = body.quietHours === undefined ? {} : body.quietHours;
    if (!isObject(quiet)) throw new NotificationChoiceError('quietHours must be an object.');
    const change = { kinds: readSwitches(body.kinds, 'kinds'), quietHours: {} };
    if (body.pushEnabled !== undefined) {
        if (typeof body.pushEnabled !== 'boolean') throw new NotificationChoiceError('pushEnabled must be true or false.');
        change.pushEnabled = body.pushEnabled;
    }
    if (body.messageText !== undefined) {
        if (typeof body.messageText !== 'boolean') throw new NotificationChoiceError('messageText must be true or false.');
        change.messageText = body.messageText;
    }
    if (quiet.enabled !== undefined) {
        if (typeof quiet.enabled !== 'boolean') throw new NotificationChoiceError('quietHours.enabled must be true or false.');
        change.quietHours.enabled = quiet.enabled;
    }
    for (const key of ['start', 'end']) {
        if (quiet[key] === undefined) continue;
        if (!isTime(quiet[key])) throw new NotificationChoiceError(`quietHours.${key} must be a time such as 22:00.`);
        change.quietHours[key] = quiet[key];
    }
    if (quiet.timeZone !== undefined) {
        if (!isTimeZone(quiet.timeZone)) throw new NotificationChoiceError('quietHours.timeZone must be a time zone such as Africa/Accra.');
        change.quietHours.timeZone = quiet.timeZone;
    }
    const allow = readSwitches(quiet.allow, 'quietHours.allow');
    const nothing = change.pushEnabled === undefined && change.messageText === undefined && !Object.keys(change.kinds).length
        && !Object.keys(change.quietHours).length && !Object.keys(allow).length;
    if (nothing) throw new NotificationChoiceError('Send pushEnabled, messageText, kinds or quietHours.', 'NOTHING_TO_UPDATE');
    change.quietHours.allow = allow;
    return change;
}

// What an older page changed. It always sends every field it knows, so a field
// that says what is already stored is not a change: a kind it has never heard
// of keeps its answer.
function changeFromOldPage(user, body) {
    const before = oldShapeOf(user);
    const sent = objectOf(body);
    const changed = (values, now) => Object.fromEntries(Object.entries(OLD_CATEGORIES)
        .filter(([key]) => typeof objectOf(values)[key] === 'boolean' && values[key] !== now[key])
        .map(([key, kind]) => [kind, values[key]]));
    const quietHours = { allow: changed(sent.bypassQuiet, before.bypassQuiet) };
    if (typeof sent.quietHoursEnabled === 'boolean') quietHours.enabled = sent.quietHoursEnabled;
    for (const [field, key] of [['quietStart', 'start'], ['quietEnd', 'end']]) {
        if (sent[field] === undefined || sent[field] === null || sent[field] === '') continue;
        if (!isTime(sent[field])) throw new NotificationChoiceError(`${field} must be a time such as 22:00.`);
        quietHours[key] = sent[field];
    }
    return {
        ...(typeof sent.pushEnabled === 'boolean' ? { pushEnabled: sent.pushEnabled } : {}),
        kinds: changed(sent.categories, before.categories),
        quietHours,
        kept: {
            ...(typeof sent.inAppEnabled === 'boolean' ? { inAppEnabled: sent.inAppEnabled } : {}),
            ...(typeof sent.emailEnabled === 'boolean' ? { emailEnabled: sent.emailEnabled } : {}),
        },
    };
}

/** The two columns after `change`, both holding the same answer. */
function columnsAfter(user, change, settings = objectOf(user?.settingsPreferences)) {
    const now = choicesOf(user);
    const quiet = { ...now.quietHours, ...change.quietHours, allow: { ...now.quietHours.allow, ...change.quietHours?.allow } };
    const setsHours = ['enabled', 'start', 'end'].some((key) => change.quietHours?.[key] !== undefined);
    if (setsHours && quiet.enabled && quiet.start === quiet.end) {
        throw new NotificationChoiceError('Quiet hours must start and end at different times.');
    }
    const pushEnabled = change.pushEnabled ?? now.pushEnabled;
    const kinds = { ...now.kinds, ...change.kinds };
    return {
        notificationPrefs: {
            ...objectOf(user?.notificationPrefs),
            ...change.kept,
            pushEnabled,
            messageText: change.messageText ?? now.messageText,
            kinds,
            quietHoursEnabled: quiet.enabled,
            quietStart: quiet.start,
            quietEnd: quiet.end,
            timeZone: quiet.timeZone,
            quietAllow: quiet.allow,
        },
        settingsPreferences: { ...settings, pushNotifications: pushEnabled, chatNotifications: kinds.messages },
    };
}

/**
 * Reads the person's two columns under a lock, saves what `work(row)` returns
 * ({ data } for User.update) and gives back the row as saved. Null when there
 * is no such person.
 */
async function changeLocked(prisma, userId, work) {
    return prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${userId} FOR UPDATE`;
        const select = { notificationPrefs: true, settingsPreferences: true };
        const row = await tx.user.findUnique({ where: { id: userId }, select });
        if (!row) return null;
        const data = work(row);
        await tx.user.update({ where: { id: userId }, data, select: { id: true } });
        return { ...row, ...data };
    });
}

const saveChoices = (prisma, userId, change) => changeLocked(prisma, userId, (row) => columnsAfter(row, change));
const saveFromOldPage = (prisma, userId, body) => changeLocked(prisma, userId, (row) => columnsAfter(row, changeFromOldPage(row, body)));

/**
 * The settings blob as the older Settings page reads it. Its two switches tell
 * the answer in force; with no answer saved they are left out, and the app keeps
 * the one on the phone.
 */
function settingsOf(row) {
    const stored = objectOf(row?.settingsPreferences);
    const c = choicesOf(row);
    const known = (key, on) => (isObject(row?.notificationPrefs) || key in stored ? { [key]: on } : {});
    return { ...stored, ...known('pushNotifications', c.pushEnabled), ...known('chatNotifications', c.kinds.messages) };
}

/**
 * The columns after an older Settings page saved. What it sends is merged into
 * what is stored, so currency and notifications no longer wipe each other.
 */
function mergeSettings(row, incoming) {
    const merged = { ...objectOf(row.settingsPreferences), ...incoming };
    const { pushNotifications, chatNotifications } = incoming;
    if (typeof pushNotifications !== 'boolean' && typeof chatNotifications !== 'boolean') {
        return { settingsPreferences: merged };
    }
    return columnsAfter(row, {
        ...(typeof pushNotifications === 'boolean' ? { pushEnabled: pushNotifications } : {}),
        kinds: typeof chatNotifications === 'boolean' ? { messages: chatNotifications } : {},
    }, merged);
}

// ── What a notice is about ──────────────────────────────────────────────────

const ofKind = (kind, names) => names.map((n) => [n, kind]);
// By the notice's own action or type. Checked before its category, because most
// notices are filed under GENERAL.
const BY_ACTION = new Map([
    ...ofKind(SECURITY, ['SECURITY_ALERT', 'ACCOUNT_STATUS', 'ACCOUNT_RESTRICTED', 'STRIKE_ISSUED', 'VIEW_ACCOUNT', 'ROLE_CHANGE',
        'KYC_STATUS', 'OPEN_KYC', 'OPEN_PROOF_OF_RESIDENCY', 'BUSINESS_KYB_RESULT', 'VENDOR_APPLICATION_RESULT']),
    ...ofKind('messages', ['FRIEND_CHAT', 'GROUP_CHAT', 'TRADE_CHAT', 'OPEN_CHAT', 'STORE_MESSAGE']),
    ...ofKind('friends', ['OPEN_FRIEND_REQUEST', 'OPEN_GROUP', 'OPEN_GROUP_INVITE', 'OPEN_GROUP_PROFILE', 'OPEN_JOIN_REQUESTS']),
    ...ofKind('orders', ['OPEN_ORDER', 'ORDER_TRACKING', 'VIEW_BUSINESS_ORDER', 'VIEW_TICKET', 'OPEN_TRANSIT_TRIPS', 'COUNTER_PROPOSAL',
        'COUNTER_PROPOSAL_ACCEPTED', 'BOOKING_RELEASED', 'TABLE_BOOKED', 'TABLE_BOOKING', 'TABLE_READY', 'REVIEW_RECEIVED']),
    ...ofKind('payments', ['OPEN_WALLET', 'WITHDRAWAL_STATUS', 'OPEN_INVOICE', 'OPEN_ESCROW', 'OPEN_PAYMENT_REQUESTS',
        'OPEN_FRIEND_TRANSFER_REQUEST', 'OPEN_SHARED_BILL', 'OPEN_SHARED_BILL_REQUEST', 'PAYMENT_TRANSFER', 'MONEY_REQUEST',
        'VIEW_SAVINGS', 'VIEW_VAULT', 'VIEW_VAULT_RECEIPT', 'OPEN_TRADE', 'OPEN_TRADE_ACCOUNTS', 'OPEN_QUEUE', 'OPEN_AD', 'PING_TOPUP',
        'OPEN_DISPUTE', 'TRADE_UPDATE', 'TRADE_COMPLETE', 'VENDOR_PING', 'OVERPAYMENT_DISPUTE', 'VENDOR_PRIORITY']),
    ...ofKind('work', ['WAITER_PASS_READY', 'WAITER_CONFIRM_NEEDED', 'WAITER_BILL_ASKED', 'YOUR_WORK']),
    ...ofKind('news', ['VIEW_LEADERBOARD', 'VIEW_ACHIEVEMENT', 'VIEW_BADGE', 'VIEW_VENDOR_STATS', 'STORE_NEWS']),
]);
const BY_CATEGORY = Object.freeze({
    SECURITY_ACCOUNT: SECURITY, ADMIN_SYSTEM: SECURITY,
    CHAT: 'messages', SOCIAL: 'friends', STOREFRONT: 'orders', SYSTEM: 'news',
    MONEY: 'payments', VAULT: 'payments', SUSU: 'payments', SMART_ROUTE: 'payments', AUCTION: 'payments', VENDOR_PRIORITY: 'payments',
});

/** The kind of a notice, from its category and its payload. */
function kindOf(category, payload) {
    const byCategory = BY_CATEGORY[String(category || '').toUpperCase()];
    if (byCategory === SECURITY) return SECURITY;
    const p = objectOf(payload);
    for (const name of [p.type, p.action]) {
        if (BY_ACTION.has(name)) return BY_ACTION.get(name);
        if (/^TRANSIT_/.test(name || '')) return 'orders';
    }
    if (byCategory) return byCategory;
    return /^\/(my-orders|bookings|business\/(orders|reservations|notifications))/.test(p.route || '') ? 'orders' : OTHER;
}

const ON_ITS_WAY = new Set(['READY', 'OUT_FOR_DELIVERY']);

/** An order or a ride that is on its way, a table that is ready, or a waiter being called: it cannot wait for the morning. */
function cannotWait(payload) {
    const p = objectOf(payload);
    const name = String(p.type || p.action || '');
    if (name.startsWith('WAITER_') || ['TRANSIT_REMINDER', 'TRANSIT_COUNTER_HOLD', 'TABLE_READY'].includes(name) || name.startsWith('TRANSIT_TRIP_')) return true;
    return name === 'ORDER_TRACKING' && ON_ITS_WAY.has(String(p.status || '').trim().toUpperCase());
}

// ── The check ───────────────────────────────────────────────────────────────

const clocks = new Map();
function clockFor(timeZone) {
    if (!clocks.has(timeZone)) {
        clocks.set(timeZone, new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }));
    }
    return clocks.get(timeZone);
}

/** Whether it is inside the person's quiet hours. They may pass midnight. */
function isQuiet({ enabled, start, end, timeZone }, now = new Date()) {
    if (!enabled || start === end) return false;
    const at = clockFor(timeZone).format(now); // "HH:MM", so the strings sort as times do
    return start < end ? at >= start && at < end : at >= start || at < end;
}

/** May a push of this kind go out to this person now? */
function mayPush(user, { kind, urgent = false, now = new Date() }) {
    if (kind === SECURITY) return true;
    const c = choicesOf(user);
    if (!c.pushEnabled || c.kinds[kind] === false) return false;
    return urgent || c.quietHours.allow[kind] === true || !isQuiet(c.quietHours, now);
}

/**
 * Pushes to a person whose row was read with PUSH_FIELDS, when they want it.
 * `category` is the stored notice's, when there is one; `data` is its payload.
 * `withoutWords` is the body for somebody who keeps messages off the lock screen.
 * Resolves true when it was handed to the push service. A failure to send
 * rejects, as the push service does: each caller already treats it as non-fatal.
 */
async function pushTo(user, { title, body, withoutWords = null, data = {}, category = null }) {
    if (!user?.fcmToken) return false;
    if (!mayPush(user, { kind: kindOf(category, data), urgent: cannotWait(data) })) return false;
    const { sendPushNotification } = require('../utils/firebaseService');
    const said = withoutWords && !choicesOf(user).messageText ? withoutWords : body;
    await sendPushNotification(user.fcmToken, title, said, data);
    return true;
}

/** The same, for a sender that only knows the person's id. */
async function pushToUser(prisma, userId, message) {
    const user = await prisma.user.findUnique({ where: { id: Number(userId) }, select: PUSH_FIELDS });
    return pushTo(user, message);
}

// ── HTTP ────────────────────────────────────────────────────────────────────

const answer = (row) => {
    const { pushEnabled, messageText, kinds, quietHours } = choicesOf(row);
    return { pushEnabled, messageText, kinds, alwaysOn: [SECURITY], quietHours };
};

const handler = (what, run) => async (req, res) => {
    try {
        const row = await run(req.app.get('prisma'), req);
        if (!row) return res.status(404).json({ success: false, message: 'User not found.' });
        res.set('Cache-Control', 'private, no-store');
        return res.json(what(row));
    } catch (err) {
        if (err instanceof NotificationChoiceError) {
            return res.status(err.status).json({ success: false, code: err.code, message: err.message });
        }
        logger.error({ err }, '[notificationChoices] request failed');
        return res.status(500).json({ success: false, message: 'Your notification choices could not be read or saved.' });
    }
};

const readRow = (prisma, req) => prisma.user.findUnique({
    where: { id: req.user.id }, select: { notificationPrefs: true, settingsPreferences: true },
});
const asNew = (row) => ({ success: true, data: answer(row) });
const asOld = (row) => ({ data: oldShapeOf(row) });

module.exports = {
    KINDS, PUSH_FIELDS, NotificationChoiceError,
    choicesOf, readChange, saveChoices, saveFromOldPage, changeLocked, settingsOf, mergeSettings,
    kindOf, cannotWait, isQuiet, mayPush, pushTo, pushToUser,
    getChoices: handler(asNew, readRow),
    putChoices: handler(asNew, (prisma, req) => saveChoices(prisma, req.user.id, readChange(req.body))),
    getOldPreferences: handler(asOld, readRow),
    putOldPreferences: handler(asOld, (prisma, req) => saveFromOldPage(prisma, req.user.id, req.body)),
};
