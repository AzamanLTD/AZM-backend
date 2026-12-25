// services/invoiceOutsidePaymentService.js
// =============================================================================
// A shop records that a cedi invoice was paid to it directly: in cash, by MoMo
// or by bank transfer. Azaman takes no part in that payment.
//
// So this only writes down what the shop says happened:
//   - the invoice goes SENT -> PAID, its cedi total copied to customerPaidGhs,
//     and how it was paid to paymentMethod. The USDC columns stay at zero, as
//     a cash close leaves them on a cedi tab (dineInCashCloseService);
//   - one AuditLog row, in the same transaction, says who recorded it;
//   - one line goes into the shop's own income book (outsidePayments/income),
//     which undo takes back with its opposite.
// No balance, platform ledger, fee, reward or history row is written, and
// payTxHash stays null: that is what tells money Azaman moved from money it
// did not (a wallet payment always sets it).
//
// The customer may have sent proof of the payment (services/outsidePayments).
// Confirming that proof goes through recordPaid here too, and marking by hand
// settles a proof that is still open. Undo lets it wait again.
//
// One request wins, however many arrive together: the change is a conditional
// update on status SENT, and every other request is answered with the invoice
// as recorded.
//
// UNDO. A shop that marked the wrong invoice can take it back for 24 hours.
// That covers the moment a mistake is usually found (counting the day's cash,
// or the next morning) and is short enough that a customer's receipt can be
// relied on afterwards.
//
// A table's invoice is settled with its tab at the till; neither action here
// touches it, or the tab and its bill would disagree.
// =============================================================================
'use strict';

const { Prisma } = require('@prisma/client');
const { audit } = require('../utils/audit');
const { addIncome, takeBackIncome } = require('./outsidePayments/income');
const proofs = require('./outsidePayments/record');

const OUTSIDE_METHODS = Object.freeze(['CASH', 'MOMO', 'BANK']);
const UNDO_WINDOW_MS = 24 * 60 * 60 * 1000;
const NOTE_MAX = 300;
const AUDIT_TARGET = 'BUSINESS_INVOICE';
const MARKED = 'INVOICE_MARKED_PAID';
const UNDONE = 'INVOICE_PAID_MARK_UNDONE';
// Many requests for one invoice wait on its row; they must not fail for
// want of a free connection.
const TX = Object.freeze({ maxWait: 15000, timeout: 20000 });

const refuse = (status, code, message) => Object.assign(new Error(message), { status, code });

const INCLUDE = Object.freeze({
  lineItems: true,
  taxLines: true,
  customer: { select: { id: true, username: true, profilePictureUrl: true } },
  dineInTab: { select: { id: true } },
});

const readNote = (note) => {
  if (note === undefined || note === null) return null;
  if (typeof note !== 'string') throw refuse(400, 'INVALID_NOTE', 'The note must be text.');
  const text = note.trim();
  if (text.length > NOTE_MAX) throw refuse(400, 'INVALID_NOTE', `The note can be at most ${NOTE_MAX} characters.`);
  return text || null;
};

const load = async (client, { invoiceId, businessProfileId }) => {
  const invoice = await client.businessInvoice.findFirst({
    where: { id: String(invoiceId), businessProfileId }, include: INCLUDE,
  });
  if (!invoice) throw refuse(404, 'INVOICE_NOT_FOUND', 'Invoice not found.');
  return invoice;
};

// The tab is only read to refuse; it is not part of an invoice's answer here.
const withoutTab = ({ dineInTab, ...invoice }) => invoice;

/** Paid to the shop directly, by its own word: never money Azaman moved. */
const isPaidOutside = (invoice) => Boolean(invoice && invoice.status === 'PAID' && !invoice.payTxHash
  && OUTSIDE_METHODS.includes(invoice.paymentMethod));

const undoUntil = (invoice) => (isPaidOutside(invoice) && invoice.paidAt
  ? new Date(new Date(invoice.paidAt).getTime() + UNDO_WINDOW_MS) : null);

const refuseTab = (invoice) => {
  if (invoice.dineInTab) {
    throw refuse(409, 'INVOICE_BELONGS_TO_TAB', 'This invoice belongs to a table. Take the payment at the till.');
  }
};

const incomeOf = (invoice) => ({ business: invoice.businessProfileId, sourceType: 'INVOICE_OUTSIDE', sourceId: invoice.id });

/**
 * SENT -> PAID in the caller's transaction, with its audit row and income line.
 * False, and nothing written, when somebody else changed the invoice first.
 */
const recordPaid = async (tx, { invoice, paymentMethod, note = null, actor, now = new Date(), test = false }) => {
  const total = new Prisma.Decimal(invoice.billTotalGhs);
  const claim = await tx.businessInvoice.updateMany({
    where: { id: invoice.id, businessProfileId: invoice.businessProfileId, status: 'SENT', currency: 'GHS', payTxHash: null, dineInTab: { is: null } },
    data: { status: 'PAID', paidAt: now, paymentMethod, customerPaidGhs: total },
  });
  if (claim.count !== 1) return false;
  await audit(tx, {
    actorId: actor?.id, actorName: actor?.name, ipAddress: actor?.ip,
    action: MARKED, targetType: AUDIT_TARGET, targetId: invoice.id,
    metadata: {
      businessProfileId: invoice.businessProfileId, invoiceRef: invoice.invoiceRef, customerId: invoice.customerId,
      method: paymentMethod, amountGhs: total.toFixed(2), note,
    },
  }, { throwOnError: true });
  await addIncome(tx, {
    ...incomeOf(invoice), category: 'INVOICE', amount: total.toFixed(2), description: `Invoice ${invoice.invoiceRef} paid by ${paymentMethod}`,
    metadata: { reference: invoice.invoiceRef, paymentMethod, recordedBy: actor?.id ?? null, ...(test ? { test: true } : {}) },
  });
  return true;
};

/** `actor`: { id, name, ip }. Answers { invoice, changed }. */
const markPaid = async (prisma, { invoiceId, businessProfileId, method, note, actor }) => {
  const paymentMethod = typeof method === 'string' ? method.trim().toUpperCase() : '';
  if (!OUTSIDE_METHODS.includes(paymentMethod)) {
    throw refuse(400, 'INVALID_METHOD', 'Say how it was paid: CASH, MOMO or BANK.');
  }
  const shopNote = readNote(note);

  const settle = (invoice) => {
    refuseTab(invoice);
    if (invoice.status === 'PAID') return { invoice: withoutTab(invoice), changed: false };
    if (invoice.currency !== 'GHS' || invoice.billTotalGhs == null) {
      throw refuse(409, 'INVOICE_NOT_IN_CEDIS', 'Only an invoice in cedis can be marked as paid here.');
    }
    if (invoice.status !== 'SENT') {
      throw refuse(409, 'INVOICE_STATE_CHANGED', invoice.status === 'DRAFT'
        ? 'Send this invoice before marking it as paid.'
        : 'A cancelled invoice cannot be marked as paid.');
    }
    return null;
  };

  const before = await load(prisma, { invoiceId, businessProfileId });
  const settled = settle(before);
  if (settled) return settled;

  return prisma.$transaction(async (tx) => {
    const recorded = await recordPaid(tx, { invoice: before, paymentMethod, note: shopNote, actor });
    const invoice = await load(tx, { invoiceId, businessProfileId });
    if (!recorded) {
      // Another request got there first: answer what it recorded, or why not.
      const answer = settle(invoice);
      if (answer) return answer;
      throw refuse(409, 'INVOICE_STATE_CHANGED', 'This invoice just changed. Open it again.');
    }
    await proofs.settledByHand(tx, 'INVOICE', invoice.id, { reviewer: actor?.id ?? null, method: paymentMethod });
    return { invoice: withoutTab(invoice), changed: true };
  }, TX);
};

const undoMarkPaid = async (prisma, { invoiceId, businessProfileId, note, actor, now = new Date() }) => {
  const shopNote = readNote(note);

  const settle = (invoice) => {
    refuseTab(invoice);
    if (invoice.status === 'SENT') return { invoice: withoutTab(invoice), changed: false };
    if (invoice.status !== 'PAID') {
      throw refuse(409, 'INVOICE_STATE_CHANGED', 'This invoice is not marked as paid.');
    }
    if (!isPaidOutside(invoice)) {
      throw refuse(409, 'PAID_IN_AZAMAN', 'This invoice was paid in Azaman, so the payment cannot be undone here.');
    }
    if (!invoice.paidAt || now.getTime() > undoUntil(invoice).getTime()) {
      throw refuse(409, 'UNDO_WINDOW_PASSED', 'An invoice can only be marked as not paid within 24 hours.');
    }
    return null;
  };

  const before = await load(prisma, { invoiceId, businessProfileId });
  const settled = settle(before);
  if (settled) return settled;

  return prisma.$transaction(async (tx) => {
    const claim = await tx.businessInvoice.updateMany({
      // paidAt ties the undo to the mark that was read, not a later one.
      where: {
        id: before.id, businessProfileId, status: 'PAID', payTxHash: null,
        paymentMethod: { in: [...OUTSIDE_METHODS] }, paidAt: before.paidAt, dineInTab: { is: null },
      },
      data: { status: 'SENT', paidAt: null, paymentMethod: null, customerPaidGhs: null },
    });
    const invoice = await load(tx, { invoiceId, businessProfileId });
    if (claim.count !== 1) {
      const answer = settle(invoice);
      if (answer) return answer;
      throw refuse(409, 'INVOICE_STATE_CHANGED', 'This invoice just changed. Open it again.');
    }
    await audit(tx, {
      actorId: actor?.id, actorName: actor?.name, ipAddress: actor?.ip,
      action: UNDONE, targetType: AUDIT_TARGET, targetId: invoice.id,
      metadata: {
        businessProfileId, invoiceRef: invoice.invoiceRef, customerId: invoice.customerId,
        method: before.paymentMethod, amountGhs: new Prisma.Decimal(before.customerPaidGhs ?? before.billTotalGhs).toFixed(2),
        markedPaidAt: before.paidAt.toISOString(), note: shopNote,
      },
    }, { throwOnError: true });
    await takeBackIncome(tx, { ...incomeOf(invoice), reason: 'The shop marked the invoice as not paid.' });
    await proofs.openAgain(tx, 'INVOICE', invoice.id);
    return { invoice: withoutTab(invoice), changed: true };
  }, TX);
};

/**
 * What the shop may do with this invoice's paid mark, and who made it. For the
 * shop only: the note is its own. A page that gets no such object is talking to
 * a server without these actions and must not offer them.
 */
const describeForShop = async (prisma, invoice, { mayManage = false, now = new Date() } = {}) => {
  const outside = isPaidOutside(invoice);
  const until = undoUntil(invoice);
  const tab = await prisma.dineInTab.findFirst({ where: { invoiceId: invoice.id }, select: { id: true } });
  // Money already going back keeps the paid mark (outsidePayments/refunds).
  const back = outside && typeof prisma.outsidePayment?.count === 'function'
    && await prisma.outsidePayment.count({ where: { kind: 'INVOICE', billId: invoice.id, refundState: { not: null } } }) > 0;
  let recorded = null;
  if (outside) {
    const row = await prisma.auditLog.findFirst({
      where: { targetType: AUDIT_TARGET, targetId: invoice.id, action: MARKED },
      orderBy: { createdAt: 'desc' }, select: { actorName: true, metadata: true, createdAt: true },
    });
    recorded = {
      method: invoice.paymentMethod, by: row?.actorName ?? null, note: row?.metadata?.note ?? null,
      at: invoice.paidAt ?? row?.createdAt ?? null,
    };
  }
  return {
    methods: [...OUTSIDE_METHODS],
    canMark: Boolean(mayManage && !tab && invoice.status === 'SENT' && invoice.currency === 'GHS'),
    canUndo: Boolean(mayManage && !tab && !back && until && now.getTime() <= until.getTime()),
    undoUntil: until ? until.toISOString() : null,
    recorded,
  };
};

module.exports = { OUTSIDE_METHODS, UNDO_WINDOW_MS, NOTE_MAX, recordPaid, markPaid, undoMarkPaid, isPaidOutside, describeForShop };
