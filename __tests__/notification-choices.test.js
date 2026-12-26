// =============================================================================
// Notification choices: one saved answer, obeyed by every sender.
//
// The real routes, services and senders run over an in-memory store that knows
// the columns of schema.prisma. Only the push service itself is replaced.
// =============================================================================

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-only-secret-for-notification-choices';
jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../utils/firebaseService', () => ({ sendPushNotification: jest.fn(async () => {}) }));
jest.mock('../middleware/authMiddleware.js', () => ({
    protect: (req, _res, next) => { req.user = { id: Number(req.get('x-user')), role: 'USER' }; next(); },
    adminOnly: (_req, _res, next) => next(),
}));

const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const request = require('supertest');
const { createStore } = require('../test-support/storeRewardsPrismaStub');
const { sendPushNotification } = require('../utils/firebaseService');
const choices = require('../services/notificationChoices');
const NotificationService = require('../services/notificationService');
const { createPushIfOffline } = require('../src/sockets/helpers');

const AMA = 1;
const NIGHT = new Date('2026-12-24T23:30:00Z');
const NOON = new Date('2026-12-24T12:00:00Z');
const QUIET = { quietHoursEnabled: true, quietStart: '22:00', quietEnd: '07:00' };
const allOn = { messages: true, friends: true, orders: true, payments: true, work: true, news: true };

function world(columns = {}) {
    const db = createStore({
        user: [{ id: AMA, username: 'ama', fcmToken: 'tok', notificationPrefs: null, settingsPreferences: null, ...columns }],
    });
    // The lock is taken on a real database; here it is only recorded.
    const locks = [];
    const transaction = db.$transaction;
    db.$transaction = (fn) => transaction((tx) => fn(Object.assign(tx, { $queryRaw: async (sql) => { locks.push(sql.join('?')); return []; } })));
    const app = express();
    app.use(express.json());
    app.set('prisma', db);
    app.use('/api/users', require('../routes/userRoutes'));
    const as = (method, url, body) => request(app)[method](`/api/users${url}`).set('x-user', String(AMA)).send(body);
    return { db, as, locks, row: () => db.tables.user[0] };
}

const wants = (columns, kind, extra = {}) => choices.mayPush(columns, { kind, now: NOON, ...extra });

beforeEach(() => sendPushNotification.mockClear());

describe('reading the answer', () => {
    test('with nothing saved everything is on and there are no quiet hours', () => {
        const c = choices.choicesOf({ notificationPrefs: null, settingsPreferences: null });
        expect(c.pushEnabled).toBe(true);
        expect(c.kinds).toEqual(allOn);
        expect(c.quietHours).toMatchObject({ enabled: false, start: '22:00', end: '07:00', timeZone: 'Africa/Accra' });
    });

    test.each([
        ['push off on the older notification page', { notificationPrefs: { pushEnabled: false } }, { pushEnabled: false }],
        ['push off on the older Settings page', { settingsPreferences: { pushNotifications: false } }, { pushEnabled: false }],
        ['chat off on the older Settings page', { settingsPreferences: { chatNotifications: false } }, { kinds: { ...allOn, messages: false } }],
        ['each older category off', { notificationPrefs: { categories: { chat: false, social: false, money: false, vendor: false, system: false } } },
            { kinds: { messages: false, friends: false, payments: false, orders: false, news: false, work: true } }],
        ['the older quiet hours', { notificationPrefs: { ...QUIET, bypassQuiet: { money: true } } }, { quietHours: { enabled: true, allow: { payments: true, messages: false } } }],
    ])('keeps %s', (_name, columns, expected) => {
        expect(choices.choicesOf(columns)).toMatchObject(expected);
    });
});

describe('the check', () => {
    const quiet = { notificationPrefs: QUIET };

    test('a kind that is off is held back, and only that kind', () => {
        const columns = { notificationPrefs: { kinds: { news: false } } };
        expect(wants(columns, 'news')).toBe(false);
        expect(wants(columns, 'orders')).toBe(true);
        expect(wants(columns, 'news', { urgent: true })).toBe(false);
    });

    test('security is never held back', () => {
        const columns = { notificationPrefs: { ...QUIET, pushEnabled: false, kinds: { security: false } } };
        expect(wants(columns, 'security', { now: NIGHT })).toBe(true);
        expect(wants(columns, 'other')).toBe(false);
    });

    test('quiet hours hold back the rest, but nothing on its way and nothing the person let through', () => {
        expect(wants(quiet, 'messages', { now: NIGHT })).toBe(false);
        expect(wants(quiet, 'messages', { now: NOON })).toBe(true);
        expect(wants(quiet, 'orders', { now: NIGHT })).toBe(false);
        expect(wants(quiet, 'orders', { now: NIGHT, urgent: true })).toBe(true);
        expect(wants({ notificationPrefs: { ...QUIET, kinds: {}, quietAllow: { messages: true } } }, 'messages', { now: NIGHT })).toBe(true);
    });

    test.each([
        ['21:59', false], ['22:00', true], ['23:59', true], ['00:00', true], ['06:59', true], ['07:00', false],
    ])('22:00 to 07:00 at %s', (time, expected) => {
        const q = { enabled: true, start: '22:00', end: '07:00', timeZone: 'Africa/Accra' };
        expect(choices.isQuiet(q, new Date(`2026-12-24T${time}:00Z`))).toBe(expected);
    });

    test('quiet hours are the person\'s own, in summer and winter', () => {
        const london = { enabled: true, start: '22:00', end: '23:00', timeZone: 'Europe/London' };
        expect(choices.isQuiet(london, new Date('2026-12-24T22:30:00Z'))).toBe(true);
        expect(choices.isQuiet(london, new Date('2026-07-24T22:30:00Z'))).toBe(false);
        expect(choices.isQuiet(london, new Date('2026-07-24T21:30:00Z'))).toBe(true);
        expect(choices.isQuiet({ ...london, start: '13:00', end: '14:00' }, new Date('2026-12-24T13:30:00Z'))).toBe(true);
    });

    test.each([
        ['SECURITY_ACCOUNT', {}, 'security'],
        ['GENERAL', { action: 'OPEN_KYC' }, 'security'],
        [null, { type: 'ACCOUNT_RESTRICTED' }, 'security'],
        [null, { type: 'GROUP_CHAT' }, 'messages'],
        ['SOCIAL', { action: 'VIEW_STORY' }, 'friends'],
        ['GENERAL', { action: 'OPEN_JOIN_REQUESTS' }, 'friends'],
        ['STOREFRONT', {}, 'orders'],
        ['GENERAL', { action: 'TRANSIT_TRIP_DELAYED' }, 'orders'],
        ['GENERAL', { route: '/bookings?tab=trips' }, 'orders'],
        ['SUSU', {}, 'payments'],
        ['GENERAL', { action: 'OPEN_WALLET' }, 'payments'],
        [null, { type: 'WAITER_PASS_READY' }, 'work'],
        ['VENDOR_PRIORITY', { action: 'VIEW_BADGE' }, 'news'],
        ['SYSTEM', {}, 'news'],
        ['GENERAL', { action: 'NEVER_SEEN' }, 'other'],
        ['GENERAL', undefined, 'other'],
    ])('%s %j is %s', (category, payload, kind) => {
        expect(choices.kindOf(category, payload)).toBe(kind);
    });

    test.each([
        [{ action: 'OPEN_ORDER', type: 'ORDER_TRACKING', status: 'OUT_FOR_DELIVERY' }, true],
        [{ action: 'OPEN_ORDER', type: 'ORDER_TRACKING', status: 'PREPARING' }, false],
        [{ action: 'TRANSIT_TRIP_BOARDING' }, true],
        [{ type: 'WAITER_CONFIRM_NEEDED' }, true],
        [{ type: 'FRIEND_CHAT' }, false],
        [undefined, false],
    ])('%j cannot wait: %s', (payload, expected) => {
        expect(choices.cannotWait(payload)).toBe(expected);
    });
});

describe('the senders', () => {
    const order = (over = {}) => ({ userId: AMA, title: 'Order', body: 'Ready', category: 'STOREFRONT', actionPayload: { action: 'OPEN_ORDER' }, ...over });

    test('a held-back push is still a stored notice and a live event', async () => {
        const { db } = world({ notificationPrefs: { kinds: { orders: false } } });
        const emit = jest.fn();
        const io = { to: () => ({ emit }), in: () => ({ allSockets: async () => new Set() }) };
        await new NotificationService(db, io).sendNotification(order());
        expect(db.tables.notification).toHaveLength(1);
        expect(emit).toHaveBeenCalledWith('new_notification', expect.objectContaining({ title: 'Order' }));
        expect(sendPushNotification).not.toHaveBeenCalled();
    });

    test('a wanted push goes out, and so does a security one with push off', async () => {
        const on = world();
        await new NotificationService(on.db, null).sendNotification(order());
        expect(sendPushNotification).toHaveBeenCalledWith('tok', 'Order', 'Ready', { action: 'OPEN_ORDER' });
        sendPushNotification.mockClear();
        const off = world({ notificationPrefs: { pushEnabled: false } });
        const service = new NotificationService(off.db, null);
        await service.sendNotification(order());
        expect(sendPushNotification).not.toHaveBeenCalled();
        await service.sendNotification(order({ category: 'SECURITY_ACCOUNT', actionPayload: { action: 'SECURITY_ALERT' } }));
        expect(sendPushNotification).toHaveBeenCalledTimes(1);
    });

    test('a notice announced after its own transaction is asked about by its category', async () => {
        const { db } = world({ notificationPrefs: { kinds: { payments: false } } });
        await new NotificationService(db, null).announce({ id: 'n', userId: AMA, title: 'Paid', body: '', category: 'MONEY', actionPayload: {} });
        expect(sendPushNotification).not.toHaveBeenCalled();
    });

    test('the socket sender asks too', async () => {
        const io = { in: () => ({ allSockets: async () => new Set() }) };
        const { db } = world({ settingsPreferences: { pushNotifications: false } });
        const push = createPushIfOffline(io, db);
        await push(AMA, 'Request', 'x', { type: 'MONEY_REQUEST' });
        expect(sendPushNotification).not.toHaveBeenCalled();
        await push(AMA, 'Restricted', 'x', { type: 'ACCOUNT_RESTRICTED' });
        expect(sendPushNotification).toHaveBeenCalledTimes(1);
    });

    test('no other file reaches the push service', () => {
        const root = path.join(__dirname, '..');
        const found = [];
        const look = (dir) => {
            for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
                const file = `${dir}/${entry.name}`;
                if (entry.isDirectory()) look(file);
                else if (/\.js$/.test(entry.name) && /sendPushNotification\s*[(,}]|getMessaging\(\)/.test(fs.readFileSync(path.join(root, file), 'utf8'))) found.push(file);
            }
        };
        ['config', 'controllers', 'lib', 'middleware', 'routes', 'services', 'src', 'utils', 'workers']
            .filter((dir) => fs.existsSync(path.join(root, dir))).forEach(look);
        expect(found.sort()).toEqual(['services/notificationChoices.js', 'utils/firebaseService.js']);
    });
});

describe('saving', () => {
    test('a change keeps every other answer, under a lock on the person', async () => {
        const w = world({ notificationPrefs: { emailEnabled: true, categories: { social: false } } });
        const first = await w.as('put', '/me/notification-choices', { kinds: { news: false } }).expect(200);
        expect(first.body.data.kinds).toEqual({ ...allOn, friends: false, news: false });
        expect(first.body.data.alwaysOn).toEqual(['security']);
        await w.as('put', '/me/notification-choices', { quietHours: { enabled: true, start: '21:00', timeZone: 'Europe/London', allow: { payments: true } } }).expect(200);
        const read = await w.as('get', '/me/notification-choices').expect(200);
        expect(read.body.data).toMatchObject({
            pushEnabled: true,
            kinds: { friends: false, news: false, orders: true },
            quietHours: { enabled: true, start: '21:00', end: '07:00', timeZone: 'Europe/London', allow: { payments: true, news: false } },
        });
        expect(w.row().notificationPrefs.emailEnabled).toBe(true);
        expect(w.locks).toHaveLength(2);
        expect(w.locks[0]).toMatch(/FROM "User" .*FOR UPDATE/);
    });

    test.each([
        [{}, 'NOTHING_TO_UPDATE'], [{ kinds: {} }, 'NOTHING_TO_UPDATE'],
        [{ kinds: { security: false } }, 'ALWAYS_ON'], [{ quietHours: { allow: { security: false } } }, 'ALWAYS_ON'],
        [{ kinds: { weather: true } }, 'INVALID_VALUE'], [{ kinds: { news: 'no' } }, 'INVALID_VALUE'], [{ kinds: [] }, 'INVALID_VALUE'],
        [{ pushEnabled: 'yes' }, 'INVALID_VALUE'], [{ quietHours: { start: '25:00' } }, 'INVALID_VALUE'],
        [{ quietHours: { timeZone: 'Mars/Base' } }, 'INVALID_VALUE'], [{ quietHours: null }, 'INVALID_VALUE'],
        [{ quietHours: { enabled: true, start: '08:00', end: '08:00' } }, 'INVALID_VALUE'],
    ])('%j is refused as %s', async (body, code) => {
        const w = world();
        const res = await w.as('put', '/me/notification-choices', body).expect(400);
        expect(res.body.code).toBe(code);
        expect(w.row().notificationPrefs).toBeNull();
    });

    test('messages may be kept off the locked screen, and no other save brings them back', async () => {
        const { as, row } = world();
        expect((await as('get', '/me/notification-choices')).body.data.messageText).toBe(true);
        expect((await as('put', '/me/notification-choices', { messageText: 'no' })).status).toBe(400);
        const saved = await as('put', '/me/notification-choices', { messageText: false });
        expect(saved.body.data).toMatchObject({ messageText: false, pushEnabled: true, kinds: allOn });
        await as('put', '/me/notification-choices', { kinds: { news: false } });
        await as('put', '/me/settings', { settingsPreferences: { chatNotifications: true } });
        expect(choices.choicesOf(row()).messageText).toBe(false);

        const notice = { title: 'Ama', body: 'see you at six', data: {}, category: 'CHAT' };
        await choices.pushTo(row(), { ...notice, withoutWords: 'Sent you a message' });
        await choices.pushTo(row(), notice);
        expect(sendPushNotification.mock.calls.map((c) => c[2])).toEqual(['Sent you a message', 'see you at six']);
    });

    test('the older notification page reads and changes the same answer without touching kinds it does not know', async () => {
        const w = world();
        await w.as('put', '/me/notification-choices', { kinds: { work: false, messages: false } }).expect(200);
        const page = (await w.as('get', '/me/notification-preferences').expect(200)).body.data;
        expect(page.categories).toEqual({ chat: false, social: true, money: true, vendor: true, system: true, security: true, admin: true });
        page.categories.money = false;
        page.categories.security = false;
        page.quietHoursEnabled = true;
        const saved = (await w.as('put', '/me/notification-preferences', page).expect(200)).body.data;
        expect(saved).toMatchObject({ quietHoursEnabled: true, categories: { money: false, chat: false, security: true } });
        const now = (await w.as('get', '/me/notification-choices')).body.data;
        expect(now.kinds).toEqual({ ...allOn, work: false, messages: false, payments: false });
        expect(now.quietHours.enabled).toBe(true);
    });

    test('saving a currency no longer wipes the notification switches, nor the other way round', async () => {
        const w = world({ settingsPreferences: { pushNotifications: false, language: 'Twi' } });
        await w.as('put', '/preferences', { preferences: { currencyDisplay: 'GHS' } }).expect(200);
        expect(w.row().settingsPreferences).toEqual({ pushNotifications: false, language: 'Twi', currencyDisplay: 'GHS' });
        await w.as('put', '/preferences', { preferences: { pushNotifications: true, chatNotifications: false } }).expect(200);
        const read = (await w.as('get', '/preferences').expect(200)).body.data.preferences;
        expect(read).toMatchObject({ currencyDisplay: 'GHS', language: 'Twi', pushNotifications: true, chatNotifications: false, hapticFeedback: true });
        const now = (await w.as('get', '/me/notification-choices')).body.data;
        expect(now).toMatchObject({ pushEnabled: true, kinds: { messages: false } });
    });

    test('the older Settings page shows an answer given on the new one, and nothing when none was given', async () => {
        const w = world();
        const before = (await w.as('get', '/preferences')).body.data.preferences;
        expect(before).not.toHaveProperty('pushNotifications');
        await w.as('put', '/me/notification-choices', { pushEnabled: false }).expect(200);
        expect((await w.as('get', '/preferences')).body.data.preferences.pushNotifications).toBe(false);
    });

    test('a settings blob cannot grow without end', async () => {
        const w = world();
        const res = await w.as('put', '/preferences', { preferences: { note: 'x'.repeat(20001) } }).expect(400);
        expect(res.body.code).toBe('TOO_LARGE');
        expect(w.row().settingsPreferences).toBeNull();
        await w.as('put', '/preferences', { preferences: null }).expect(400);
    });
});
