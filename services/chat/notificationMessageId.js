'use strict';

// The receiving app can match an alert to a live message using only the
// stored row's opaque id. Never substitute a draft key, content or file URL.
module.exports = function notificationMessageId(message) {
    const id = message?.id;
    return typeof id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(id) ? { messageId: id } : {};
};
