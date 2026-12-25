// services/support/notices.js — the notices around a conversation. They never
// carry any of its words: a notice can show on a locked phone.
'use strict';

const logger = require('../../src/config/logger');

async function send(notificationService, notice) {
    if (!notificationService) return;
    try {
        await notificationService.sendNotification(notice);
    } catch (err) {
        // The message is already kept; only the notice is lost.
        logger.error({ err }, '[support] notice not sent');
    }
}

const tellPerson = (notificationService, conversation) => send(notificationService, {
    userId: conversation.userId,
    title: 'Azaman support',
    body: 'You have a new answer.',
    category: 'GENERAL',
    actionPayload: { action: 'OPEN_SUPPORT', route: `/support/${conversation.id}`, conversationId: conversation.id },
});

const tellStaff = (notificationService, userId, body) => send(notificationService, {
    userId,
    title: 'Azaman support desk',
    body: `${body} Open Support in the admin portal.`,
    category: 'GENERAL',
    actionPayload: { action: 'OPEN_SUPPORT_DESK' },
});

module.exports = { tellPerson, tellStaff };
