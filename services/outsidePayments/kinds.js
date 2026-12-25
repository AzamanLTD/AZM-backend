'use strict';

// =============================================================================
// The bills a person can pay a business for outside Azaman, one adapter each.
//
//   load(tx, id, { lock })  the bill, or null when there is none to show.
//       `lock` holds its row (and what it depends on) to the end of the
//       transaction, always before the payment record is locked.
//   confirm(tx, bill, how)  what "the shop has the money" does to the bill, by
//       the same rule as when it is paid any other way, with the income entry.
//       `how`: { method, actor: { id, name, ip }, now, test }.
//   changed(app, bill)      the live events older apps already listen to.
//
// A loaded bill:
//   kind, id, businessId, outlet, payer, reference, title, amount ("45.00" or null)
//   issuedAt   since when the customer owes it
//   paid       it is settled, however that happened
//   open       it can still be paid
//   blocked    { code, message, instead? } why it cannot be paid here now
//   closed     { reason, at } when it was called off unpaid: TAKEN (somebody
//              else bought the item), NOT_PAID_IN_TIME or CANCELLED. Money can
//              still turn up for it.
//   direct     { method, at } when the business wrote down itself that it has the
//              money, else null. Such a payment can be given back without a proof.
//   rights     the permissions that let staff record this payment themselves
//   support    what a message to Azaman can point at (services/support/links)
// =============================================================================

const { Prisma } = require('@prisma/client');
const { audit } = require('../../utils/audit');
const sharedBills = require('../sharedBillService');
const transit = require('../transitReservationService');
const invoices = require('../invoiceOutsidePaymentService');
const roomBill = require('../stayFolioService');
const { addIncome } = require('./income');
const { billNumberOf } = require('../billNumber');
const { tableLeft } = require('../tableState');

const money = (value) => (value == null ? null : new Prisma.Decimal(value).toFixed(2));
const positive = (value) => (value != null && new Prisma.Decimal(value).gt(0) ? money(value) : null);
const blockedBy = (code, message, more = {}) => ({ code, message, ...more });
const NOT_CEDIS = blockedBy('NOT_IN_CEDIS', 'This bill is not in cedis, so it cannot be paid here.');
const IN_AZAMAN = blockedBy('PAID_IN_AZAMAN', 'This is paid in Azaman, not to the business directly.');
const NO_AMOUNT = blockedBy('AMOUNT_UNKNOWN', 'The amount of this bill is not known. Ask the business.');
const closedAs = (off, reason, at) => (off ? { reason: reason === 'UNPAID_TIMEOUT' ? 'NOT_PAID_IN_TIME' : 'CANCELLED', at } : null);
const objectOf = (value) => (value && typeof value === 'object' && !Array.isArray(value) ? value : {});
const income = (tx, bill, how, entry) => addIncome(tx, {
    business: bill.businessId, sourceId: bill.id, amount: bill.amount, ...entry,
    metadata: { reference: bill.reference, paymentMethod: how.method, recordedBy: how.actor.id, ...(how.test ? { test: true } : {}), ...entry.metadata },
});
/** An escrow that was never funded holds nothing. */
const holdsMoney = (escrow) => Boolean(escrow) && !['DRAFT', 'EXPIRED', 'REFUNDED'].includes(escrow.status);
const changedElsewhere = () => Object.assign(new Error('This bill just changed. Open it again.'), { status: 409, code: 'BILL_CHANGED' });
const emitTo = (app, userIds, event, payload) => {
    const io = app.get('socketio');
    if (io) for (const id of new Set(userIds.filter((u) => u != null))) io.to(`user_${id}`).emit(event, payload);
};

const INVOICE = {
    async load(tx, id, { lock }) {
        if (lock) await tx.$queryRaw`SELECT id FROM "BusinessInvoice" WHERE id=${id} FOR UPDATE`;
        const row = await tx.businessInvoice.findUnique({ where: { id }, include: { dineInTab: { select: { id: true } } } });
        // A draft is the shop's own until it is sent.
        if (!row || row.status === 'DRAFT') return null;
        const amount = row.currency === 'GHS' ? positive(row.billTotalGhs) : null;
        let blocked = null;
        if (row.dineInTab) blocked = blockedBy('PAID_WITH_TABLE', 'This is the bill of a table. Pay the table bill.', { instead: { kind: 'TABLE', id: row.dineInTab.id } });
        else if (row.currency !== 'GHS') blocked = NOT_CEDIS;
        else if (!amount) blocked = NO_AMOUNT;
        return {
            kind: 'INVOICE', id: row.id, businessId: row.businessProfileId, outlet: row.locationId, payer: row.customerId,
            reference: row.invoiceRef, title: 'Invoice', amount, paid: row.status === 'PAID', open: row.status === 'SENT', blocked,
            closed: closedAs(row.status === 'VOIDED', null, row.voidedAt),
            issuedAt: row.sentAt,
            direct: invoices.isPaidOutside(row) && !row.dineInTab ? { method: row.paymentMethod, at: row.paidAt } : null,
            rights: ['invoices.manage'], support: null, row,
        };
    },
    async confirm(tx, bill, how) {
        if (!(await invoices.recordPaid(tx, { invoice: bill.row, paymentMethod: how.method, actor: how.actor, now: how.now, test: how.test }))) throw changedElsewhere();
    },
    changed(app, bill, business) {
        emitTo(app, [bill.payer, business.userId], 'invoice_paid', {
            invoiceId: bill.id, invoiceRef: bill.reference, businessName: business.businessName, status: 'PAID', currency: 'GHS',
            billTotalGhs: bill.amount, customerPaidGhs: bill.amount, recordedByShop: true,
        });
    },
};

// The table's bill, and the room bill of a hotel, which is the same kind of tab.
const tabReference = (tab) => billNumberOf(tab.id, tab.openedAt);

async function tabAmount(tx, tab) {
    // A bill already written as an invoice is that invoice's total.
    if (tab.invoice?.status === 'SENT' && tab.invoice.currency === 'GHS') return { total: tab.invoice.billTotalGhs, subtotal: tab.invoice.subtotalGhs, taxTotal: tab.invoice.taxTotalGhs };
    return sharedBills.tabTotals(tx, tab);
}

const TABLE = {
    async load(tx, id, { lock }) {
        if (lock) await sharedBills.lockTabRow(tx, id);
        const tab = await tx.dineInTab.findUnique({
            where: { id }, include: { items: { orderBy: { addedAt: 'asc' } }, invoice: true, table: { select: { label: true } } },
        });
        // A walk-in tab belongs to no account; it is paid at the till.
        if (!tab || tab.customerId == null) return null;
        let blocked = null;
        let totals = null;
        if (tab.escrowId) blocked = IN_AZAMAN;
        else if (tab.currency !== 'GHS') blocked = NOT_CEDIS;
        else if (tab.status === 'OPEN') blocked = blockedBy('BILL_NOT_READY', 'The bill has not been brought yet. Ask for the bill first.');
        else if (tab.status === 'FINALIZED') {
            try {
                totals = await tabAmount(tx, tab);
            } catch (err) {
                if (err.code !== 'GHS_PRICE_UNAVAILABLE') throw err;
                blocked = NO_AMOUNT;
            }
            if (totals && await sharedBills.paidByShares(tx, tab.id)) {
                blocked = blockedBy('PAID_BY_SHARES', 'People at the table are paying their own parts of this bill.');
            }
        }
        const amount = positive(totals ? totals.total : tab.grandTotalGhs);
        return {
            kind: 'TABLE', id: tab.id, businessId: tab.businessProfileId, outlet: tab.locationId, payer: tab.customerId,
            reference: tabReference(tab), title: tab.reservationId ? 'Room bill' : (tab.table?.label ? `Table ${tab.table.label}`.replace(/^Table Table/i, 'Table') : 'Table bill'),
            amount, paid: ['PAID', 'CLOSED'].includes(tab.status), open: tab.status === 'FINALIZED', blocked: blocked || (tab.status === 'FINALIZED' && !amount ? NO_AMOUNT : null),
            closed: closedAs(['CANCELLED', 'VOID', 'VOIDED'].includes(tab.status), null, tab.closedAt),
            issuedAt: tab.closedAt,
            rights: tab.reservationId ? ['hotel.folio.settle'] : ['orders.manage'], support: null, row: tab, totals,
        };
    },
    async confirm(tx, bill, { method, actor, now, test }) {
        const { row: tab, totals } = bill;
        const closed = await tx.dineInTab.updateMany({
            // Closed as the till closes it (services/businessOS/dineInCashCloseService).
            where: { id: tab.id, status: 'FINALIZED', escrowId: null },
            data: {
                status: 'PAID', closedAt: now, paymentMethod: method,
                subtotalGhs: totals.subtotal, taxTotalGhs: totals.taxTotal, tipGhs: new Prisma.Decimal(0), grandTotalGhs: totals.total,
            },
        });
        if (closed.count !== 1) throw changedElsewhere();
        await tableLeft(tx, tab.tableId, now);
        if (tab.invoice?.status === 'SENT') {
            await tx.businessInvoice.updateMany({
                where: { id: tab.invoice.id, status: 'SENT', payTxHash: null },
                data: { status: 'PAID', paidAt: now, paymentMethod: method, customerPaidGhs: totals.total },
            });
        }
        await income(tx, bill, { method, actor, test }, {
            sourceType: 'DINE_IN_OUTSIDE', category: 'DINE_IN', description: `${bill.title} paid by ${method} (${bill.reference})`,
            metadata: { tabId: tab.id, subtotal: money(totals.subtotal), taxTotal: money(totals.taxTotal) },
        });
    },
    changed(app, bill, business) {
        emitTo(app, [bill.payer, business.userId], 'dine_in_tab_paid', { tabId: bill.id, invoiceId: bill.row.invoiceId, customerPays: null, recordedByShop: true });
    },
};

const TABLE_SHARE = {
    async load(tx, id, { lock }) {
        if (!(await sharedBills.isEnabled(tx))) return null;
        const head = await tx.sharedBillShare.findUnique({ where: { id }, select: { bill: { select: { id: true, subjectType: true, subjectId: true } } } });
        if (!head || head.bill.subjectType !== 'DINE_IN_TAB') return null;
        if (lock) {
            await sharedBills.lockTabRow(tx, head.bill.subjectId);
            await sharedBills.lockBill(tx, head.bill.id);
        }
        const [share, tab] = await Promise.all([
            tx.sharedBillShare.findUnique({ where: { id }, include: { bill: true } }),
            tx.dineInTab.findUnique({ where: { id: head.bill.subjectId } }),
        ]);
        if (!share || !tab) return null;
        const wholeBill = await tx.outsidePayment.count({ where: { kind: 'TABLE', billId: tab.id, OR: [{ status: 'WAITING' }, { received: { gt: 0 } }] } });
        return {
            kind: 'TABLE_SHARE', id: share.id, businessId: share.bill.businessProfileId, outlet: tab.locationId, payer: share.userId,
            reference: tabReference(tab), title: 'Your part of the table bill', amount: positive(share.amountGhs),
            paid: share.status === 'PAID', open: share.status === 'UNPAID' && share.bill.status === 'OPEN' && tab.status === 'FINALIZED',
            blocked: wholeBill ? blockedBy('PAID_BY_HOST', 'Somebody is paying the whole bill.') : null,
            closed: closedAs(share.status === 'UNPAID' && ['CANCELLED', 'VOID', 'VOIDED'].includes(tab.status), null, tab.closedAt),
            issuedAt: share.createdAt,
            rights: tab.reservationId ? ['hotel.folio.settle'] : ['orders.manage'], support: null, row: share, tab,
        };
    },
    async confirm(tx, bill, { method, actor, test }) {
        bill.settled = await sharedBills.settleShareOutside(tx, { tab: bill.tab, billId: bill.row.billId, shareId: bill.id, method });
        await income(tx, bill, { method, actor, test }, {
            sourceType: 'DINE_IN_SHARE_OUTSIDE', category: 'DINE_IN', description: `Part of a table bill paid by ${method} (${bill.reference})`,
            metadata: { tabId: bill.tab.id, billId: bill.row.billId, shareId: bill.id, billSettled: bill.settled.fullyPaid },
        });
    },
    changed(app, bill, business) {
        if (bill.settled?.fullyPaid) emitTo(app, [bill.tab.customerId, bill.payer, business.userId], 'dine_in_tab_paid', { tabId: bill.tab.id, invoiceId: null, customerPays: null, recordedByShop: true });
        else emitTo(app, [bill.tab.customerId, bill.payer], 'shared_bill_updated', { tabId: bill.tab.id });
    },
};

const STAY = {
    async load(tx, id, { lock }) {
        if (lock) await tx.$queryRaw`SELECT id FROM "Reservation" WHERE id=${id} FOR UPDATE`;
        const row = await tx.reservation.findUnique({ where: { id }, include: { escrow: { select: { status: true } }, businessProfile: { select: { category: true } } } });
        // A walk-in without an Azaman account has nobody to send a proof.
        if (!row || row.customerId == null) return null;
        const direct = objectOf(objectOf(row.metadata).directPayment);
        const held = holdsMoney(row.escrow);
        // What is left after a deposit the desk took.
        const owed = roomBill.nightsOwed(row);
        const amount = owed ? positive(owed) : null;
        // Brought or settled with the nights on it, the room bill is where they are paid.
        const onBill = direct.at ? null : await roomBill.nightsOnBill(tx, row.id);
        const billed = onBill && onBill.tab.status !== 'OPEN'
            ? blockedBy('ON_ROOM_BILL', row.dayStay ? 'This day stay is on the room bill. Pay it there.' : 'These nights are on the room bill. Pay them there.', { instead: { kind: 'TABLE', id: onBill.tab.id } }) : null;
        return {
            kind: 'STAY', id: row.id, businessId: row.businessProfileId, outlet: row.locationId, payer: row.customerId,
            reference: row.reservationRef, title: row.dayStay ? 'Day stay' : row.businessProfile.category === 'HOSPITALITY' ? 'Room booking' : 'Booking', amount,
            paid: Boolean(direct.at || held), open: ['PENDING', 'CONFIRMED', 'CHECKED_IN'].includes(row.status) && !direct.at,
            blocked: row.escrow && !['EXPIRED', 'REFUNDED'].includes(row.escrow.status) ? IN_AZAMAN
                : row.currency !== 'GHS' ? NOT_CEDIS : billed || (amount ? null : NO_AMOUNT),
            closed: closedAs(['CANCELLED_CUSTOMER', 'CANCELLED_BUSINESS'].includes(row.status) && !direct.at && !held, row.cancelReason, row.cancelledAt),
            issuedAt: row.createdAt,
            direct: direct.at ? { method: direct.method ?? null, at: direct.at } : null,
            rights: ['reservations.manage'], support: { type: 'STAY', id: row.id }, row,
        };
    },
    async confirm(tx, bill, { method, actor, now, test }) {
        const { row } = bill;
        const pending = row.status === 'PENDING';
        const payment = { method, by: actor.id, at: now.toISOString(), amountGhs: bill.amount };
        if (!(await roomBill.takeNightsOff(tx, row.id))) throw changedElsewhere();
        const claimed = await tx.reservation.updateMany({
            where: { id: row.id, status: row.status },
            data: {
                ...(pending ? { status: 'CONFIRMED', confirmedAt: now } : {}),
                metadata: { ...objectOf(row.metadata), directPayment: payment },
            },
        });
        if (claimed.count !== 1) throw changedElsewhere();
        await audit(tx, {
            actorId: actor.id, actorName: actor.name, ipAddress: actor.ip, action: 'STAY_DIRECT_PAYMENT_RECORDED', targetType: 'RESERVATION', targetId: row.id,
            metadata: { reservationRef: row.reservationRef, businessProfileId: row.businessProfileId, from: row.status, to: pending ? 'CONFIRMED' : row.status, directPayment: payment },
        }, { throwOnError: true });
        await income(tx, bill, { method, actor, test }, { sourceType: 'STAY_OUTSIDE', category: 'ROOM', description: `${bill.title} ${bill.reference} paid by ${method}` });
        bill.confirmedNow = pending;
    },
    changed(app, bill) {
        if (!bill.confirmedNow) return;
        require('../webhookEmitter').emitWebhookEvent(bill.businessId, 'reservation.confirmed', {
            reservationId: bill.id, reservationRef: bill.reference, customerId: bill.payer, status: 'CONFIRMED',
        });
    },
};

const SEAT = {
    async load(tx, id, { lock }) {
        if (lock) await tx.$queryRaw`SELECT id FROM "TransitBooking" WHERE id=${id} FOR UPDATE`;
        const row = await tx.transitBooking.findUnique({ where: { id }, include: { trip: { select: { status: true } }, seats: { select: { seatId: true } }, escrow: { select: { status: true } } } });
        if (!row || !row.tripId || row.customerId == null) return null;
        const direct = transit.directPaymentOf(row);
        const counter = objectOf(row.metadata).paidBy === 'CASH';
        const held = holdsMoney(row.escrow);
        const amount = row.currency === 'GHS' ? positive(row.amountGhs) : null;
        const running = row.trip && !['CANCELLED', 'ARRIVED', 'COMPLETED'].includes(row.trip.status);
        return {
            kind: 'SEAT', id: row.id, businessId: row.businessProfileId, outlet: null, payer: row.customerId, reference: row.bookingRef,
            title: `${row.seats.length === 1 ? 'Seat' : 'Seats'} ${row.seats.map((s) => s.seatId).join(', ')}`.trim(), amount,
            paid: Boolean(direct || counter || held), open: ['PENDING', 'CONFIRMED'].includes(row.status) && !direct && !counter && Boolean(running),
            blocked: row.escrowId ? IN_AZAMAN : row.currency !== 'GHS' ? NOT_CEDIS : amount ? null : NO_AMOUNT,
            closed: closedAs(row.status === 'CANCELLED' && !direct && !counter && !held, row.cancelReason, row.updatedAt),
            issuedAt: row.createdAt,
            direct: direct ? { method: direct.method, at: direct.at } : counter ? { method: 'CASH', at: row.createdAt } : null,
            rights: ['transit.counter.sell', 'transit.trips.manage'], support: { type: 'TRIP', id: row.id }, row,
        };
    },
    async confirm(tx, bill, { method, actor, now, test }) {
        const out = await transit.confirmReservationTx(tx, {
            bookingId: bill.id, businessProfileId: bill.businessId, actorUserId: actor.id, actorName: actor.name,
            paid: true, how: method, ipAddress: actor.ip, now,
        });
        if (!out.paymentRecorded) throw changedElsewhere();
        bill.settled = out;
        await income(tx, bill, { method, actor, test }, { sourceType: 'SEAT_OUTSIDE', category: 'TRANSIT', description: `Coach seats ${bill.reference} paid by ${method}` });
    },
    changed(app, bill) {
        const { id, bookingRef, status, tripId } = bill.settled.booking;
        emitTo(app, [bill.payer], 'transit_booking_update', { id, bookingRef, status, tripId });
    },
};

module.exports = { INVOICE, TABLE, TABLE_SHARE, STAY, SEAT, ORDER: require('./orders').ORDER };
