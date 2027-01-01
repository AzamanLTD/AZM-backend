'use strict';

const { isRecord } = require('./transactionRecords');
const timedPreview = (message) =>
    (message.expiresAt != null || message.disappearAfterSeconds > 0) && !isRecord(message)
        ? 'Disappearing message' : null;

// Inbox snapshots can outlive the conversation's expiry timer. Keep the
// original text and media in the conversation, never in a timed preview.
function inboxPreview(message, direct = false) {
    const label = timedPreview(message);
    if (label) {
        return { messageType: 'DISAPPEARING', content: label };
    }
    const messageType = direct ? message.messageType : message.type;
    const content = direct && !['TEXT', 'SYSTEM'].includes(messageType)
        ? `[${messageType.replace(/_/g, ' ')}]`
        : message.content ?? null;
    return { messageType, content };
}

module.exports = { inboxPreview, timedPreview };
