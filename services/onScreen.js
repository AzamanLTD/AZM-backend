'use strict';

// =============================================================================
// Is the Azaman app in front of this person right now?
//
// Only then is a phone alert kept back: the app shows its own banner. Any other
// open line says nothing about the phone. A portal page in a browser stays
// connected all day, and an app that was put away keeps its line for a while.
//
//   a browser   sends an Origin with its connection; the phone app never does.
//   the app     says `app_on_screen` true or false as it comes and goes. An
//               older app that never says so counts as on screen while connected.
//               New apps also renew a short lease while visible. If the OS
//               suspends one before it can say goodbye, a live socket must
//               not suppress phone alerts indefinitely.
// =============================================================================

const logger = require('../src/config/logger');

const isBrowser = (socket) => Boolean(socket.handshake?.headers?.origin);
// Three 25-second intervals tolerate transient delays. Use the server clock
// and plain socket.data so other Socket.IO workers see the same expiry.
const SCREEN_LEASE_MS = 75_000;
function appInFront(socket) {
    if (socket.connected === false || isBrowser(socket) || socket.data?.onScreen === false) return false;
    const until = socket.data?.screenLeaseUntil;
    return until === undefined || (Number.isFinite(until) && until > Date.now());
}

/** Listens to one connection telling whether its app is on screen. */
function followScreen(socket) {
    // Remote Socket.IO adapters include data, but not our local socket.user.
    // Only the authenticated connection supplies the account, never an event.
    if (socket.user?.id) socket.data = { ...socket.data, screenUserId: String(socket.user.id) };
    socket.on('app_on_screen', (value) => {
        if (typeof value !== 'boolean') return;
        socket.data = Object.assign(socket.data || {}, { onScreen: value });
        if (socket.data.screenLeaseUntil !== undefined) {
            socket.data.screenLeaseUntil = value ? Date.now() + SCREEN_LEASE_MS : 0;
        }
    });
    socket.on('app_screen_lease', (value) => {
        // A delayed heartbeat cannot undo an explicit background report.
        if (value !== true || socket.data?.onScreen !== true || isBrowser(socket)) return;
        socket.data.screenLeaseUntil = Date.now() + SCREEN_LEASE_MS;
    });
}

/** True only when an app of this person is on screen. */
async function isAppOnScreen(io, userId) {
    if (!io || typeof io.in !== 'function') return false;
    try {
        const sockets = await io.in(`user_${userId}`).fetchSockets();
        return sockets.some(appInFront);
    } catch (err) {
        // An extra alert is better than a missed one.
        logger.warn({ err: err && err.message }, '[onScreen] could not be read; the alert goes out');
        return false;
    }
}

module.exports = { followScreen, isAppOnScreen, appInFront };
