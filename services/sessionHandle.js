// services/sessionHandle.js
// =============================================================================
// The name a signed-in device goes by outside the server.
//
// A refresh token's id IS the refresh token, so it may never be shown, put in
// an access token or written to a log. This is a keyed hash of it. The list of
// devices shows it, signing a device out takes it, and each access token
// carries the handle of the refresh token it was issued with (claim `sid`), so
// a request says which device it came from without sending its refresh token.
//
// A refresh gives a device a new refresh token, and with it a new handle.
// =============================================================================
'use strict';

const crypto = require('crypto');

function sessionHandle(tokenId) {
    return crypto
        .createHmac('sha256', String(process.env.JWT_SECRET || ''))
        .update(`azaman-session-handle:${tokenId}`)
        .digest('hex')
        .slice(0, 32);
}

/**
 * The handle of the device a request came from, or null when it cannot be
 * told: an access token issued before the claim existed, from a client that
 * does not send its refresh token either.
 */
function currentHandle(req) {
    if (typeof req.user?.sid === 'string' && req.user.sid) return req.user.sid;
    const sent = req.headers?.['x-refresh-token'];
    return typeof sent === 'string' && sent ? sessionHandle(sent) : null;
}

/**
 * Ends this person's live connections (Socket.IO and the raw /ws bridge) whose
 * device `ends(handle)` picks. A connection is checked when it opens, not
 * after, so without this a signed-out device goes on receiving messages. The
 * handle is null for a connection opened with an older access token.
 *
 * Best effort: the sign-out is already saved when this runs, and it must never
 * be reported as failed because a connection could not be closed. On two
 * servers without a shared adapter only this server's connections are closed;
 * the others end at the device's next request, which is refused.
 */
async function closeConnections(app, userId, ends, logger) {
    try {
        const io = app.get('socketio');
        if (typeof io?.in === 'function') {
            const room = io.in(`user_${userId}`);
            if (ends === everyDevice) {
                await room.disconnectSockets(true);
            } else {
                for (const socket of await room.fetchSockets()) {
                    if (!ends(socket.data?.sid ?? null)) continue;
                    try {
                        socket.disconnect(true);
                    } catch (err) {
                        logger.warn({ err: err?.message, userId }, '[sessions] one socket could not be closed');
                    }
                }
            }
        }
    } catch (err) {
        logger.warn({ err: err?.message, userId }, '[sessions] Socket.IO connections could not be closed');
    }
    try {
        await app.get('wsBridge')?.closeUser?.(userId, ends);
    } catch (err) {
        logger.warn({ err: err?.message, userId }, '[sessions] raw connections could not be closed');
    }
}

const everyDevice = () => true;
function closeAllConnections(app, userId, logger) {
    return closeConnections(app, userId, everyDevice, logger);
}

module.exports = { sessionHandle, currentHandle, closeConnections, closeAllConnections };
