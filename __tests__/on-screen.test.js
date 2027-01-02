'use strict';

/**
 * A phone alert is kept back only while the app is in front of the person. A
 * portal page open in a browser, or an app that was put away, says nothing
 * about the phone: the alert goes out.
 */
jest.mock('../utils/firebaseService', () => ({ sendPushNotification: jest.fn(async () => 'sent'), isPushReady: () => true }));

const { sendPushNotification } = require('../utils/firebaseService');
const NotificationService = require('../services/notificationService');
const { createPushIfOffline } = require('../src/sockets/helpers');
const { followScreen, isAppOnScreen } = require('../services/onScreen');

const PERSON = 7;
const app = (data = {}) => ({ handshake: { headers: { 'user-agent': 'Dart/3' } }, data });
const portal = () => ({ handshake: { headers: { origin: 'https://portal.example' } }, data: {} });
const lines = (...sockets) => ({
    to: () => ({ emit() {} }),
    in: (room) => ({ fetchSockets: async () => (room === `user_${PERSON}` ? sockets : []) }),
});
const db = { user: { findUnique: async () => ({ id: PERSON, fcmToken: 'tok' }) } };

beforeEach(() => jest.clearAllMocks());

describe.each([
    ['no open line', [], true],
    ['only a portal page in a browser', [portal()], true],
    ['an app that was put away', [app({ onScreen: false })], true],
    ['an app put away and a portal page', [app({ onScreen: false }), portal()], true],
    ['the app on screen', [app({ onScreen: true })], false],
    ['an older app that never says', [app()], false],
    ['one phone on screen, one put away', [app({ onScreen: false }), app({ onScreen: true })], false],
    ['a disconnected native socket in a stale room snapshot', [{ ...app({ onScreen: true }), connected: false }], true],
    ['a suspended phone past its last foreground lease', [app({ onScreen: true, screenLeaseUntil: 1 })], true],
])('%s', (_what, sockets, rings) => {
    test(rings ? 'the phone rings' : 'the app shows it itself', async () => {
        await new NotificationService(db, lines(...sockets)).announce({
            id: 'n', userId: PERSON, title: 'Kente Shop answered you', body: 'Open the message to read it.', actionPayload: { type: 'STORE_MESSAGE' },
        });
        expect(sendPushNotification).toHaveBeenCalledTimes(rings ? 1 : 0);
        sendPushNotification.mockClear();
        await createPushIfOffline(lines(...sockets), db)(PERSON, 'Trade', 'Started');
        expect(sendPushNotification).toHaveBeenCalledTimes(rings ? 1 : 0);
    });
});

test('when it cannot be read, the alert goes out', async () => {
    expect(await isAppOnScreen({ in: () => ({ fetchSockets: async () => { throw new Error('no adapter'); } }) }, PERSON)).toBe(false);
    expect(await isAppOnScreen(null, PERSON)).toBe(false);
});

test('the app tells whether it is on screen, with a yes or a no and nothing else', () => {
    const heard = {};
    const socket = { data: { kept: 1 }, on: (event, fn) => { heard[event] = fn; } };
    followScreen(socket);
    heard.app_on_screen(false);
    expect(socket.data).toEqual({ kept: 1, onScreen: false });
    heard.app_on_screen({ onScreen: true });
    heard.app_on_screen('true');
    expect(socket.data.onScreen).toBe(false);
    heard.app_on_screen(true);
    expect(socket.data.onScreen).toBe(true);
});

test('only a fresh native foreground heartbeat can renew the lease and a pause wins immediately', async () => {
    const heard = {};
    const socket = { ...app(), on: (event, fn) => { heard[event] = fn; } };
    const io = lines(socket);
    followScreen(socket);
    jest.useFakeTimers({ now: 100_000 });
    try {
        heard.app_on_screen(true);
        heard.app_screen_lease(true);
        jest.setSystemTime(150_000);
        heard.app_screen_lease(true);
        jest.setSystemTime(224_999);
        expect(await isAppOnScreen(io, PERSON)).toBe(true);
        heard.app_screen_lease({ until: 999_999 });
        heard.app_screen_lease('true');
        jest.setSystemTime(225_000);
        expect(await isAppOnScreen(io, PERSON)).toBe(false);
        heard.app_screen_lease(true);
        expect(await isAppOnScreen(io, PERSON)).toBe(true);
        heard.app_on_screen(false);
        heard.app_screen_lease(true);
        expect(await isAppOnScreen(io, PERSON)).toBe(false);
        heard.app_on_screen(true);
        expect(await isAppOnScreen(io, PERSON)).toBe(true);
    } finally {
        jest.useRealTimers();
    }
});
