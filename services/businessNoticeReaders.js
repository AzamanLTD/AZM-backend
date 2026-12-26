// services/businessNoticeReaders.js
// =============================================================================
// Who sees which notice of a business.
//
// The owner sees all of them. A member of staff sees the notices of the work
// they hold a right for, and nothing else: somebody who answers bookings sees
// bookings, not what an invoice brought in. So the owner decides who sees what
// by giving and taking rights; there is no second list to keep. What concerns
// the business itself (its papers, a penalty, its trust level, its followers)
// stays with the owner.
//
// "Read" belongs to the person. The owner's mark is on the notice (isRead); a
// member of staff has their own: everything up to BusinessEmployee.noticesReadAt,
// and single notices after it in BusinessNoticeRead.
// =============================================================================
'use strict';

const { normalizePermissions } = require('../config/permissionTemplates');
const { requestedBusinessIdOf } = require('./businessSelection');

const ORDERS = ['orders.view', 'orders.manage'];
const MONEY = ['finance.view'];
const BOOKINGS = ['reservations.view', 'reservations.manage', 'hotel.front_desk.manage'];
const TRIPS = ['transit.trips.view', 'transit.trips.manage', 'transit.counter.sell'];
const TABLES = ['restaurant.dinein.manage', 'restaurant.floor.serve'];
const INVOICES = ['invoices.view', 'invoices.manage'];

const BY_TYPE = Object.freeze({
    NEW_ORDER: ORDERS, ORDER_SATISFIED: ORDERS, ORDER_CANCELLED: ORDERS, ORDER_DISPUTED: ['orders.manage'],
    ORDER_FUNDED: MONEY, ORDER_SETTLED: MONEY, ORDER_REFUNDED: MONEY,
    RESERVATION_NEW: BOOKINGS, RESERVATION_CONFIRMED: BOOKINGS, RESERVATION_CHECKED_IN: BOOKINGS, RESERVATION_NO_SHOW: BOOKINGS, COUNTER_PROPOSAL: BOOKINGS,
    TRANSIT_BOOKING_NEW: TRIPS, TRANSIT_NO_SHOW: TRIPS, TRANSIT_REMINDER: TRIPS,
    DINE_IN_TAB_OPENED: TABLES, DINE_IN_TAB_FINALIZED: TABLES, DINE_IN_TAB_PAID: TABLES, DINE_IN_BILL_REQUESTED: TABLES,
    INVOICE_SENT: INVOICES, INVOICE_PAID: INVOICES,
});

// BUSINESS_UPDATE says what it is about in metadata.opens (services/tellBusiness.js).
// PERSON is not here: such a notice speaks of somebody by name.
const BY_OPENS = Object.freeze({
    ORDER: ['orders.manage'],
    RESERVATION: BOOKINGS,
    TRIP: TRIPS,
    TABLE_BOOKING: ['reservations.view', 'reservations.manage', 'restaurant.tables.manage'],
    TIME_OFF: ['shifts.approve_timeoff'],
    SWAP: ['shifts.approve_swap'],
    ROOM_TASK: ['hotel.housekeeping.manage', 'hotel.front_desk.manage'],
    CUSTOMER_CHAT: ['customers.messages'],
    REVIEW: ['reviews.view', 'reviews.respond'],
    VEHICLE: ['transit.fleet.manage'],
    INVOICE: INVOICES,
});

// PAYMENT_TO_CHECK says which kind of bill in metadata.kind; the rights are those
// that may answer it (services/outsidePayments/kinds.js). An order is answered by
// the owner and the people named for its branch, who are told on their own phones.
const BY_BILL = Object.freeze({
    INVOICE: ['invoices.manage'],
    STAY: ['reservations.manage'],
    SEAT: ['transit.counter.sell', 'transit.trips.manage'],
});

const named = (table, value) => (Object.prototype.hasOwnProperty.call(table, value) ? table[value] : []);
const heldOf = (stored) => {
    const list = normalizePermissions(stored || []);
    return list.includes('*') ? ['*'] : list.includes('notifications.view') ? list : [];
};
const some = (held, rights) => rights.some((right) => held.includes(right));
const among = (held, table) => Object.keys(table).filter((key) => some(held, table[key]));

/** May somebody with these stored rights see this notice? */
function maySee(stored, notice) {
    const held = heldOf(stored);
    if (held.includes('*')) return true;
    if (notice.type === 'BUSINESS_UPDATE') return some(held, named(BY_OPENS, notice.metadata?.opens));
    if (notice.type === 'PAYMENT_TO_CHECK') return some(held, named(BY_BILL, notice.metadata?.kind));
    return some(held, named(BY_TYPE, notice.type));
}

/** The same rule as a database filter. {} is everything; null is nothing at all. */
function noticeFilter(stored) {
    const held = heldOf(stored);
    if (held.includes('*')) return {};
    const types = among(held, BY_TYPE);
    const either = [
        ...(types.length ? [{ type: { in: types } }] : []),
        ...among(held, BY_OPENS).map((opens) => ({ type: 'BUSINESS_UPDATE', metadata: { path: ['opens'], equals: opens } })),
        ...among(held, BY_BILL).map((kind) => ({ type: 'PAYMENT_TO_CHECK', metadata: { path: ['kind'], equals: kind } })),
    ];
    return either.length ? { OR: either } : null;
}

/**
 * Whose notices this person reads: { businessProfileId, staff } or null when
 * there is nothing for them. `staff` is null for the owner, else
 * { employeeId, readAt, filter }. An administrator looking in reads none.
 */
async function readerOf(prisma, req) {
    // An administrator in one of Azaman's testing businesses reads as its owner.
    if (await require('./businessActor').testingOwnerId(prisma, req)) {
        return { businessProfileId: req.adminBusinessScope.businessProfileId, staff: null };
    }
    const { resolveBusinessContext } = require('../middleware/requirePermission');
    const context = await resolveBusinessContext(prisma, req.user, { requestedBusinessId: requestedBusinessIdOf(req) });
    if (!context) return null;
    const { businessProfileId } = context;
    if (context.isBusinessOwner) return { businessProfileId, staff: null };
    const employee = await prisma.businessEmployee.findUnique({
        where: { businessProfileId_userId: { businessProfileId, userId: req.user.id } },
        select: { id: true, status: true, permissions: true, noticesReadAt: true },
    });
    if (!employee || employee.status !== 'ACTIVE') return null;
    const filter = noticeFilter(employee.permissions);
    return filter && { businessProfileId, staff: { employeeId: employee.id, readAt: employee.noticesReadAt, filter } };
}

/** The user ids of active staff who may see this notice. */
async function staffWhoSee(prisma, notice) {
    const staff = await prisma.businessEmployee.findMany({
        where: { businessProfileId: notice.businessProfileId, status: 'ACTIVE' }, select: { userId: true, permissions: true },
    });
    return staff.filter((member) => maySee(member.permissions, notice)).map((member) => member.userId);
}

module.exports = { BY_TYPE, BY_OPENS, BY_BILL, maySee, noticeFilter, readerOf, staffWhoSee };
