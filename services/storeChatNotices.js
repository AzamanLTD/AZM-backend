'use strict';

// =============================================================================
// A message between a customer and a business reaches the other side's phone,
// also when their app is closed (services/tellBusiness.js does the sending).
//
//   from the customer   the owner, and staff who may read and answer customers'
//                       messages. A tap opens the conversation: CUSTOMER_CHAT
//                       { customerId }.
//   from the business   the customer. type STORE_MESSAGE { businessId,
//                       businessName }; the route is the app's inbox.
//
// Several messages in a row are one ring: nobody is told again while the same
// side is still writing (its last message is younger than STILL_WRITING_MS). A
// customer who read that last one and left is told again.
//
// What was written is not in the notice: it shows on a locked phone, and people
// write numbers and addresses in a chat. The thing it is about is named.
//
// Call after the commit. Nothing here throws.
// =============================================================================

const logger = require('../src/config/logger');
const { tellBusiness, tellPerson } = require('./tellBusiness');
const notificationMessageId = require('./chat/notificationMessageId');

const MESSAGES_RIGHTS = Object.freeze(['customers.messages']);
const STILL_WRITING_MS = 2 * 60 * 1000;

/**
 * @param conversation  { conversationId, businessProfileId, participantBId }: the customer is B
 * @param message       { id, createdAt, senderId }
 * @param about         what the question is about ("Kente tote"), when the customer asked from there
 */
async function tellOtherSide(app, { conversation, message, about = null }) {
    try {
        const prisma = app.get('prisma');
        const customerId = conversation.participantBId;
        const fromCustomer = message.senderId === customerId;
        const last = await prisma.message.findFirst({
            where: { conversationId: conversation.conversationId, id: { not: message.id } },
            orderBy: { createdAt: 'desc' }, select: { senderId: true, createdAt: true, status: true },
        });
        if (last && last.status !== 'read' && (last.senderId === customerId) === fromCustomer
            && new Date(message.createdAt) - new Date(last.createdAt) < STILL_WRITING_MS) return;

        if (fromCustomer) {
            const customer = await prisma.user.findUnique({ where: { id: customerId }, select: { displayName: true } });
            await tellBusiness(app, {
                businessProfileId: conversation.businessProfileId, rights: MESSAGES_RIGHTS, except: customerId,
                title: about ? 'A customer has a question' : 'New message from a customer',
                body: `${customer?.displayName || 'A customer'} wrote to you${about ? ` about ${about}` : ''}. Open it to answer.`,
                opens: 'CUSTOMER_CHAT', ids: { customerId, ...notificationMessageId(message) },
            });
            return;
        }
        const business = await prisma.businessProfile.findUnique({
            where: { id: conversation.businessProfileId }, select: { businessName: true },
        });
        await tellPerson(app, {
            userId: customerId,
            title: `${business.businessName} answered you`,
            body: 'Open the message to read it.',
            payload: {
                type: 'STORE_MESSAGE', route: '/messages', businessId: conversation.businessProfileId,
                businessName: business.businessName, ...notificationMessageId(message),
            },
        });
    } catch (err) {
        logger.warn({ err: err && err.message }, '[storeChatNotices] not told');
    }
}

module.exports = { tellOtherSide, STILL_WRITING_MS };
