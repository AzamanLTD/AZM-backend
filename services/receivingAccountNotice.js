'use strict';

// Tells the owner that the account customers pay into was changed or removed.
// That is what somebody holding their phone would do, so it goes out in the app
// and on every other channel they have. One that fails does not stop the others.

const logger = require('../src/config/logger');
const emailService = require('./emailService');
const { mask } = require('./receivingAccount');
const { SUPPORT, availableChannels } = require('./signIn/passwordReset');

async function tellOwner(app, { userId, business, account = null, waiting = false }) {
    const prisma = app.get('prisma');
    const [user, profile] = await Promise.all([
        prisma.user.findUnique({ where: { id: userId }, select: { email: true, phoneNumber: true, phoneVerified: true, isDeleted: true } }),
        prisma.businessProfile.findUnique({ where: { id: business }, select: { businessName: true } }),
    ]);
    if (!user || user.isDeleted || !profile) return;
    const what = account ? `${account.provider} ${mask(account.accountNumber)}` : null;
    const title = account ? 'Your receiving account' : 'Receiving account removed';
    const said = !account ? `Customers of ${profile.businessName} no longer see an account to pay into.`
        : waiting ? `A new account for payments to ${profile.businessName} was sent to Azaman to check: ${what}.`
            : `Customers of ${profile.businessName} now pay into ${what}.`;
    const body = `${said} If this was not you, write to ${SUPPORT} now.`;
    const ways = {
        app: () => app.get('notificationService')?.sendNotification({
            userId, title, body, category: 'SECURITY_ACCOUNT', actionPayload: { route: '/business/notifications', type: 'RECEIVING_ACCOUNT_CHANGED' },
        }),
        email: () => (user.email && emailService.provider !== 'mock'
            ? emailService.send({ to: user.email, subject: `Azaman: ${title.toLowerCase()}`, text: body }) : null),
        text: () => (user.phoneVerified && user.phoneNumber && availableChannels(app, 'app').text
            ? app.get('smsService').sendSMS(user.phoneNumber, `Azaman: ${body}`) : null),
    };
    for (const [way, tell] of Object.entries(ways)) {
        try {
            await tell();
        } catch (err) {
            logger.warn({ userId, way, code: err.code || err.name }, '[receivingAccount] could not tell the owner this way');
        }
    }
}

module.exports = { tellOwner };
