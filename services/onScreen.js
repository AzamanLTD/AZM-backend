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
// =============================================================================

const logger = require('../src/config/logger');

const isBrowser = (socket) => Boolean(socket.handshake?.headers?.origin);
const appInFront = (socket) => !isBrowser(socket) && socket.data?.onScreen !== false;

/** Listens to one connection telling whether its app is on screen. */
function followScreen(socket) {
    // Remote Socket.IO adapters include data, but not our local socket.user.
    // Only the authenticated connection supplies the account, never an event.
    if (socket.user?.id) socket.data = { ...socket.data, screenUserId: String(socket.user.id) };
    socket.on('app_on_screen', (value) => {
        if (typeof value === 'boolean') socket.data = Object.assign(socket.data || {}, { onScreen: value });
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
