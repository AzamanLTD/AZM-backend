// services/bizNotificationService.js
// =============================================================================
// AZAMAN — Business Notification Service (2026-06-17)
// =============================================================================

const logger = require('../src/config/logger');
const { cediTextFor, partsOf } = require('./merchantCediText');

let _socketIo = null;
const setSocketIO = (io) => { _socketIo = io || null; };

// Every kind the database knows (enum BizNotifType). A kind left out here is
// a notice nobody at the business ever sees: business-notice-kinds.test.js.
const VALID_TYPES = new Set([
    'NEW_ORDER', 'ORDER_FUNDED', 'ORDER_SATISFIED', 'ORDER_DISPUTED',
    'ORDER_SETTLED', 'ORDER_CANCELLED', 'ORDER_REFUNDED', 'KYB_STATUS_CHANGED',
    'INVOICE_PAID', 'INVOICE_SENT',
    'RESERVATION_NEW', 'RESERVATION_CONFIRMED', 'RESERVATION_CHECKED_IN', 'RESERVATION_NO_SHOW', 'COUNTER_PROPOSAL',
    'TRANSIT_BOOKING_NEW', 'TRANSIT_NO_SHOW', 'TRANSIT_REMINDER',
    'DINE_IN_TAB_OPENED', 'DINE_IN_TAB_FINALIZED', 'DINE_IN_TAB_PAID', 'DINE_IN_BILL_REQUESTED',
    'FOLLOWED_BUSINESS', 'AD_POST_CREATED', 'PENALTY_CHARGED', 'PENALTY_REFUNDED', 'TRUST_LEVEL_CHANGED',
    'PAYMENT_TO_CHECK', 'BUSINESS_UPDATE',
]);

const DINE_IN_TYPES = new Set([
    'DINE_IN_TAB_OPENED', 'DINE_IN_TAB_FINALIZED', 'DINE_IN_TAB_PAID',
    'DINE_IN_BILL_REQUESTED',
]);

const _clip = (value, max) => {
    if (value == null) return null;
    const str = String(value);
    return str.length > max ? str.slice(0, max) : str;
};

const _orderLabel = (order) =>
    order.orderRef || (order.ticketId ? `#${String(order.ticketId).slice(-8)}` : 'your order');

// Money in these lines is cedis only (services/merchantCediText.js): a cedi
// order's own amount, else "≈ GH₵ x" at the current rate, else no amount.
const _withAmount = (amountText, withIt, without) => (amountText ? withIt(amountText) : without);

const _defaultCopy = (type, order, amountText = null) => {
    const ref = _orderLabel(order);
    const item = order.title ? `\"${order.title}\"` : ref;
    switch (type) {
        case 'NEW_ORDER': return { title: 'New order', body: _withAmount(amountText, (a) => `New order ${item} · ${a}`, `New order ${item}.`) };
        case 'ORDER_FUNDED': return { title: 'Order paid', body: _withAmount(amountText, (a) => `A buyer paid ${a} for order ${ref}. It is held until the order is complete.`, `A buyer paid for order ${ref}. It is held until the order is complete.`) };
        case 'ORDER_SATISFIED': return { title: 'The customer has the order', body: `The customer confirmed order ${ref}.` };
        case 'ORDER_DISPUTED': return { title: 'A customer disputes an order', body: `A dispute was raised on order ${ref}.` };
        case 'ORDER_SETTLED': return { title: 'Payment released', body: _withAmount(amountText, (a) => `Payment released: ${a} for order ${ref}.`, `Payment released for order ${ref}.`) };
        case 'ORDER_REFUNDED': return { title: 'Order refunded', body: `Order ${ref} was refunded to the buyer.` };
        case 'ORDER_CANCELLED': return { title: 'Order cancelled', body: `Order ${ref} was cancelled before it was paid.` };
        default: return { title: 'Order changed', body: `Order ${ref} was updated.` };
    }
};

const ORDER_TYPES_WITH_AMOUNT = new Set(['NEW_ORDER', 'ORDER_FUNDED', 'ORDER_SETTLED']);

/**
 * What people call a tab: its table ("Test table 1", a bare "4" as "Table 4"),
 * else the walk-in's name, else the end of its id. `who` is the guest.
 */
const _tabNames = (tab, tabId) => {
    const label = tab?.table?.label?.trim();
    const place = label ? (/^[A-Za-z]?\d+[A-Za-z]?$/.test(label) ? `Table ${label}` : label) : tab?.guestLabel?.trim();
    return {
        place: place || (tabId ? `Tab ${String(tabId).slice(-8)}` : 'A tab'),
        who: tab?.customer?.displayName || (tab?.customer?.username ? `@${tab.customer.username}` : null),
    };
};

const _dineInCopy = (type, { place, who }, amountText = null) => {
    switch (type) {
        case 'DINE_IN_TAB_OPENED': return { title: 'A tab is open', body: who ? `${place}: a tab is open for ${who}.` : `${place}: a tab is open.` };
        case 'DINE_IN_TAB_FINALIZED': return { title: 'The bill is with the guest', body: `${place} is awaiting customer payment${amountText ? ` · ${amountText}` : ''}.` };
        case 'DINE_IN_TAB_PAID': return { title: 'A tab is paid', body: `${place} has been paid and closed.` };
        case 'DINE_IN_BILL_REQUESTED': return { title: 'A table asks for the bill', body: `${place}: the customer would like the bill.` };
        default: return { title: 'A tab changed', body: `${place} was changed.` };
    }
};

const createNotification = async (prisma, { businessProfileId, type, title, body, metadata }) => {
    try {
        if (!businessProfileId) throw new Error('businessProfileId is required.');
        if (!VALID_TYPES.has(type)) throw new Error(`Invalid notification type: ${type}`);
        const cleanTitle = _clip(title, 200);
        const cleanBody = _clip(body, 500);
        if (!cleanTitle) throw new Error('title is required.');
        if (!cleanBody) throw new Error('body is required.');
        return await prisma.businessNotification.create({
            data: { businessProfileId, type, title: cleanTitle, body: cleanBody, metadata: metadata && typeof metadata === 'object' ? metadata : null }
        });
    } catch (err) {
        logger.error({ err: err }, '[bizNotificationService.createNotification]');
        return null;
    }
};

const _emitNotificationSignal = (notification, recipient, ioOverride) => {
    const io = ioOverride || _socketIo;
    if (!io || !notification || !recipient?.userId) return;
    const payload = {
        notificationId: notification.id,
        businessProfileId: notification.businessProfileId,
        type: notification.type,
        orderId: recipient.orderId || null,
        orderRef: recipient.orderRef || null,
        ticketId: recipient.ticketId || null,
        escrowId: notification.metadata?.escrowId || null,
        createdAt: notification.createdAt
    };
    try { io.to(`user_${recipient.userId}`).emit('biz_notification', payload); }
    catch (err) { logger.warn({ err, notificationId: notification.id }, '[bizNotificationService] realtime emit failed'); }
};

/** The same signal for the staff whose work it is (services/businessNoticeReaders). Best effort. */
const _signalStaff = async (prisma, notification, recipient, ioOverride) => {
    if (!notification || !(ioOverride || _socketIo) || !prisma.businessEmployee) return;
    try {
        const { staffWhoSee } = require('./businessNoticeReaders');
        for (const userId of await staffWhoSee(prisma, notification)) {
            if (userId !== recipient?.userId) _emitNotificationSignal(notification, { ...recipient, userId }, ioOverride);
        }
    } catch (err) {
        logger.warn({ err, notificationId: notification.id }, '[bizNotificationService] staff not signalled');
    }
};
const _signalAll = async (prisma, notification, recipient, ioOverride) => {
    _emitNotificationSignal(notification, recipient, ioOverride);
    await _signalStaff(prisma, notification, recipient, ioOverride);
};

const notifyOrderEvent = async (prisma, { escrowId, type, title, body, extraMetadata }) => {
    try {
        if (!escrowId) return null;
        const order = await prisma.businessOrder.findFirst({
            where: { escrowId },
            select: {
                id: true, businessProfileId: true, productId: true, ticketId: true,
                title: true, amountUsdc: true, amountGhs: true, currency: true, orderRef: true,
                businessProfile: { select: { userId: true } }
            }
        });
        if (!order) return null;
        const amountText = !body && ORDER_TYPES_WITH_AMOUNT.has(type)
            ? await cediTextFor(prisma, partsOf(order, { ghs: 'amountGhs', usdc: 'amountUsdc' }))
            : null;
        const copy = _defaultCopy(type, order, amountText);
        const notification = await createNotification(prisma, {
            businessProfileId: order.businessProfileId,
            type, title: title || copy.title, body: body || copy.body,
            metadata: { orderId: order.id, orderRef: order.orderRef, ticketId: order.ticketId, escrowId, productId: order.productId, amount: Number(order.amountUsdc), ...(extraMetadata || {}) }
        });
        if (notification) await _signalAll(prisma, notification, { userId: order.businessProfile.userId, orderId: order.id, orderRef: order.orderRef, ticketId: order.ticketId });
        return { notification, order };
    } catch (err) {
        logger.error({ err: err }, '[bizNotificationService.notifyOrderEvent]');
        return null;
    }
};

/** Persist and signal a business-facing dine-in lifecycle event. */
const notifyDineInEvent = async (prisma, {
    businessProfileId, tabId, type, title, body, totalAmount, extraMetadata, io,
}) => {
    try {
        if (!tabId) throw new Error('tabId is required.');
        if (!DINE_IN_TYPES.has(type)) throw new Error(`Invalid dine-in notification type: ${type}`);
        let businessId = businessProfileId;
        if (!businessId) {
            const tab = await prisma.dineInTab.findUnique({ where: { id: tabId }, select: { businessProfileId: true } });
            businessId = tab?.businessProfileId || null;
        }
        if (!businessId) return null;
        const business = await prisma.businessProfile.findUnique({ where: { id: businessId }, select: { id: true, userId: true } });
        if (!business) return null;
        let tab = null;
        if (!title || !body) {
            try {
                tab = await prisma.dineInTab.findUnique({
                    where: { id: tabId },
                    select: {
                        currency: true, grandTotalGhs: true, guestLabel: true,
                        table: { select: { label: true } }, customer: { select: { displayName: true, username: true } },
                    },
                });
            } catch (_) { /* the notice still goes, by the end of the tab's id and with no amount */ }
        }
        // A tab's total is said in cedis: a cedi tab's own grand total, else
        // the USDC total converted (≈), else no amount.
        let amountText = null;
        if (!body && type === 'DINE_IN_TAB_FINALIZED') {
            let parts = {};
            if (tab?.currency === 'GHS') parts = { ghs: tab.grandTotalGhs };
            else if (tab && totalAmount != null) parts = { usdc: totalAmount };
            amountText = await cediTextFor(prisma, parts);
        }
        const copy = _dineInCopy(type, _tabNames(tab, tabId), amountText);
        const notification = await createNotification(prisma, {
            businessProfileId: business.id, type, title: title || copy.title, body: body || copy.body,
            metadata: { tabId, ...(totalAmount != null ? { totalAmount: Number(totalAmount) } : {}), ...(extraMetadata || {}) }
        });
        if (notification) await _signalAll(prisma, notification, { userId: business.userId }, io);
        return notification;
    } catch (err) {
        logger.error({ err: err }, '[bizNotificationService.notifyDineInEvent]');
        return null;
    }
};

/** Persist and signal a coach reservation for the operator (services/transitReservationService). */
const notifyTransitReservation = async (prisma, { businessProfileId, ownerUserId, title, body, metadata, io }) => {
    const notification = await createNotification(prisma, {
        businessProfileId, type: 'TRANSIT_BOOKING_NEW', title, body, metadata,
    });
    if (notification) await _signalAll(prisma, notification, { userId: ownerUserId }, io);
    return notification;
};

/** Persist and signal a payment made outside Azaman for everyone who may check it (services/outsidePayments). */
const notifyPaymentToCheck = async (prisma, { businessProfileId, reviewers, title, body, metadata, io }) => {
    const notification = await createNotification(prisma, { businessProfileId, type: 'PAYMENT_TO_CHECK', title, body, metadata });
    if (notification) for (const userId of reviewers) _emitNotificationSignal(notification, { userId }, io);
    return notification;
};

const _encodeCursor = ({ createdAt, id }) => Buffer.from(JSON.stringify({ createdAt: new Date(createdAt).toISOString(), id }), 'utf8').toString('base64url');
const _decodeCursor = (cursor) => {
    try {
        const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
        if (parsed && typeof parsed.id === 'string' && typeof parsed.createdAt === 'string') {
            const createdAt = new Date(parsed.createdAt);
            if (!Number.isNaN(createdAt.getTime())) return { id: parsed.id, createdAt };
        }
    } catch (_) {}
    return { id: cursor };
};

// `staff` below is a member of staff ({ employeeId, readAt, filter }, from
// services/businessNoticeReaders) or null for the owner. Staff see only the
// notices of their work and have their own "read" marks.
const _seenBy = (businessProfileId, staff) => ({ businessProfileId, ...(staff ? staff.filter : {}) });
const _unreadBy = (staff) => (staff
    ? { createdAt: { gt: staff.readAt }, reads: { none: { employeeId: staff.employeeId } } }
    : { isRead: false });
const _asReadBy = (staff) => ({ reads, ...row }) => ({ ...row, isRead: row.createdAt <= staff.readAt || (reads || []).length > 0 });

const getNotifications = async (prisma, businessProfileId, { limit, cursor, unreadOnly } = {}, staff = null) => {
    if (!businessProfileId) throw new Error('businessProfileId is required.');
    const take = Math.min(Math.max(parseInt(limit, 10) || 20, 1), 50);
    const where = _seenBy(businessProfileId, staff);
    if (unreadOnly === true || unreadOnly === 'true') Object.assign(where, _unreadBy(staff));
    let cursorFilter = {};
    if (cursor) {
        const decoded = _decodeCursor(cursor);
        const anchor = await prisma.businessNotification.findFirst({ where: { id: decoded.id, ..._seenBy(businessProfileId, staff) }, select: { id: true, createdAt: true } });
        if (!anchor) throw new Error('Notification cursor must reference an existing notification.');
        cursorFilter = { OR: [{ createdAt: { lt: anchor.createdAt } }, { createdAt: anchor.createdAt, id: { lt: anchor.id } }] };
    }
    const pageWhere = cursor ? { AND: [where, cursorFilter] } : where;
    const [rows, unreadCount] = await Promise.all([
        prisma.businessNotification.findMany({ where: pageWhere, take: take + 1, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], ...(staff ? { include: { reads: { where: { employeeId: staff.employeeId }, select: { employeeId: true } } } } : {}) }),
        prisma.businessNotification.count({ where: { ..._seenBy(businessProfileId, staff), ..._unreadBy(staff) } })
    ]);
    const hasMore = rows.length > take;
    const page = hasMore ? rows.slice(0, take) : rows;
    const notifications = staff ? page.map(_asReadBy(staff)) : page;
    const last = notifications[notifications.length - 1];
    return { notifications, hasMore, nextCursor: hasMore && last ? _encodeCursor(last) : null, unreadCount };
};

const getUnreadCount = async (prisma, businessProfileId, staff = null) => {
    if (!businessProfileId) throw new Error('businessProfileId is required.');
    return prisma.businessNotification.count({ where: { ..._seenBy(businessProfileId, staff), ..._unreadBy(staff) } });
};
const markAsRead = async (prisma, notificationId, businessProfileId, staff = null) => {
    if (!notificationId) throw new Error('notificationId is required.');
    if (!businessProfileId) throw new Error('businessProfileId is required.');
    if (staff) {
        const row = await prisma.businessNotification.findFirst({ where: { id: notificationId, ..._seenBy(businessProfileId, staff) } });
        if (!row) throw new Error('Notification not found.');
        if (row.createdAt > staff.readAt) {
            await prisma.businessNoticeRead.createMany({ data: [{ employeeId: staff.employeeId, notificationId }], skipDuplicates: true });
        }
        return { ...row, isRead: true };
    }
    const result = await prisma.businessNotification.updateMany({ where: { id: notificationId, businessProfileId }, data: { isRead: true } });
    if (result.count === 0) throw new Error('Notification not found.');
    return prisma.businessNotification.findUnique({ where: { id: notificationId } });
};
const markAllAsRead = async (prisma, businessProfileId, staff = null) => {
    if (!businessProfileId) throw new Error('businessProfileId is required.');
    if (staff) {
        const updated = await getUnreadCount(prisma, businessProfileId, staff);
        // One moment for both: a notice that arrives meanwhile stays unread.
        const readAt = new Date();
        await prisma.$transaction([
            prisma.businessEmployee.update({ where: { id: staff.employeeId }, data: { noticesReadAt: readAt } }),
            prisma.businessNoticeRead.deleteMany({ where: { employeeId: staff.employeeId, notification: { createdAt: { lte: readAt } } } }),
        ]);
        return { updated };
    }
    const result = await prisma.businessNotification.updateMany({ where: { businessProfileId, isRead: false }, data: { isRead: true } });
    return { updated: result.count };
};

module.exports = { createNotification, notifyOrderEvent, notifyDineInEvent, notifyTransitReservation, notifyPaymentToCheck, getNotifications, getUnreadCount, markAsRead, markAllAsRead, setSocketIO };
