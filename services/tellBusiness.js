// services/tellBusiness.js
// =============================================================================
// Telling a business that something waits for it, and telling one person about
// their work or their order. One place, so every kind of business does it alike.
//
//   tellBusiness(app, { ... })   the owner, and active staff who hold one of
//                                the rights that can answer. A row in the
//                                business's notices, and each person's own
//                                notice with a push when their app is closed.
//   tellPerson(app, { ... })     one person: a customer, or a member of staff.
//
// Call after the commit. A notice that fails never undoes or repeats what was
// saved, so neither of these ever throws.
//
// `opens` says what a tap opens. The app and the portal read it from the
// notice's payload, with the ids beside it:
//   ORDER { orderId } · RESERVATION { reservationId } · TRIP { tripId } ·
//   TABLE_BOOKING { bookingId } · PERSON { employeeId } · TIME_OFF { requestId } ·
//   SWAP { swapId } · ROOM_TASK { taskId } · CUSTOMER_CHAT { customerId } ·
//   REVIEW { reviewId } · VEHICLE { vehicleId } · INVOICE { invoiceId }
// Older apps do not know it and open the business's notices, or Work for staff.
//
// Money: an amount is said in cedis or not at all. Never a phone number, an
// account or a transaction ID: a push shows on a locked phone.
// =============================================================================
'use strict';

const logger = require('../src/config/logger');
const { normalizePermissions } = require('../config/permissionTemplates');
const { createNotification } = require('./bizNotificationService');

const OPENS = Object.freeze(['ORDER', 'RESERVATION', 'TRIP', 'TABLE_BOOKING', 'PERSON', 'TIME_OFF', 'SWAP', 'ROOM_TASK', 'CUSTOMER_CHAT', 'REVIEW', 'VEHICLE', 'INVOICE']);

const holdsOne = (stored, rights) => {
    const held = normalizePermissions(stored || []);
    return held.includes('*') || rights.some((right) => held.includes(right));
};

/**
 * Who can answer: the owner first, then active staff who hold one of `rights`.
 * With no rights named, only the owner. Nobody twice. [{ userId, isOwner }]
 */
async function whoCanAnswer(prisma, { businessProfileId, rights = [] }) {
    const business = await prisma.businessProfile.findUnique({ where: { id: businessProfileId }, select: { userId: true } });
    if (!business) return [];
    const people = [{ userId: business.userId, isOwner: true }];
    if (rights.length) {
        const staff = await prisma.businessEmployee.findMany({
            where: { businessProfileId, status: 'ACTIVE' }, select: { userId: true, permissions: true },
        });
        for (const member of staff) {
            if (member.userId !== business.userId && holdsOne(member.permissions, rights)) people.push({ userId: member.userId, isOwner: false });
        }
    }
    return people;
}

async function sendOne(app, { userId, title, body, category, payload, actorId }) {
    const service = app.get('notificationService');
    if (!service) return false;
    try {
        await service.sendNotification({ userId, title, body, category, actionPayload: payload, ...(actorId ? { actorId } : {}) });
        return true;
    } catch (err) {
        logger.warn({ err, userId, type: payload.type }, '[tellBusiness] notice failed');
        return false;
    }
}

const checkOpens = (opens) => {
    if (!OPENS.includes(opens)) throw new Error(`Unknown page for a notice: ${opens}`);
};

/**
 * @param app      the Express app (prisma, notificationService, socketio)
 * @param rights   who else than the owner can answer, e.g. ['reservations.manage']
 * @param opens    see above; `ids` are its ids
 * @param type     the business notice's kind (BizNotifType); BUSINESS_UPDATE when no other fits
 * @param except   the user id of whoever caused it: they already know
 * Returns how many people were told.
 */
async function tellBusiness(app, { businessProfileId, rights = [], title, body, opens, ids = {}, type = 'BUSINESS_UPDATE', except = null, category = 'STOREFRONT' }) {
    try {
        checkOpens(opens);
        const prisma = app.get('prisma');
        const people = (await whoCanAnswer(prisma, { businessProfileId, rights })).filter((person) => person.userId !== except);
        const row = await createNotification(prisma, { businessProfileId, type, title, body, metadata: { ...ids, opens } });
        const io = app.get('socketio');
        let told = 0;
        for (const { userId, isOwner } of people) {
            if (io && row) {
                try {
                    io.to(`user_${userId}`).emit('biz_notification', { notificationId: row.id, businessProfileId, type, opens, ...ids, createdAt: row.createdAt });
                } catch (err) { logger.warn({ err }, '[tellBusiness] live signal failed'); }
            }
            const sent = await sendOne(app, {
                userId, title, body, category, actorId: except,
                payload: {
                    ...ids,
                    route: isOwner ? '/business/notifications' : '/worker',
                    action: isOwner ? 'VIEW_BUSINESS_ORDER' : 'OPEN_WORK',
                    type: 'BUSINESS_UPDATE', side: 'BUSINESS', businessId: businessProfileId, opens,
                },
            });
            if (sent) told += 1;
        }
        return told;
    } catch (err) {
        logger.error({ err, businessProfileId, opens }, '[tellBusiness] failed');
        return 0;
    }
}

/**
 * One person about their own order, stay, ride or job. `payload` is what the
 * app already opens for that kind (e.g. { action: 'OPEN_ORDER', orderId }).
 */
async function tellPerson(app, { userId, title, body, payload, category = 'STOREFRONT' }) {
    // A walk-in guest or a counter buyer has no account to tell.
    if (userId === null || userId === undefined) return false;
    return sendOne(app, { userId, title, body, category, payload: { ...payload } });
}

/** A member of staff about their own work: added, a new role, a shift, a day off answered. */
const tellWorker = (app, { userId, businessProfileId, title, body, opens = 'PERSON', ids = {} }) => {
    checkOpens(opens);
    return tellPerson(app, {
        userId, title, body,
        payload: { ...ids, route: '/worker', action: 'OPEN_WORK', type: 'YOUR_WORK', side: 'WORKER', businessId: businessProfileId, opens },
    });
};

// Set once at start, for work that has no request behind it (the kitchen finishing
// an order). Null until then, and in a process that sends nothing.
let running = null;
const rememberApp = (app) => { running = app || null; };
const theApp = () => running;

module.exports = { tellBusiness, tellPerson, tellWorker, whoCanAnswer, rememberApp, theApp, OPENS };
