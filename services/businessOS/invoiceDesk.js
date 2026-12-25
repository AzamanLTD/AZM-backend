// services/businessOS/invoiceDesk.js
// =============================================================================
// What whoever writes a shop's invoices needs beside the invoice itself:
//
//   people     who can be billed without typing a number: those this shop has
//              dealt with (an invoice, an order, a stay, a trip, a table or a
//              chat), the latest first
//   remind     asks the customer once more, at most once a day, and never while
//              the shop still has to look at a payment they say they made
//   waiting    what is still to be paid, and how much of it is late
//   repeats    the next copy of an invoice that repeats, as a draft; whoever may
//              send it is told
//
// No money moves here.
// =============================================================================
'use strict';

const { Prisma } = require('@prisma/client');
const { audit } = require('../../utils/audit');
const { newBillNumber } = require('../billNumber');
const logger = require('../../src/config/logger');

const DAY_MS = 24 * 60 * 60 * 1000;
const MOST_PEOPLE = 30;
const REMINDED = 'INVOICE_REMINDED';
const refuse = (status, code, message) => Object.assign(new Error(message), { status, code });

/** Ghana's day, as a date with no time. */
const dayOf = (at) => new Date(`${at.toISOString().slice(0, 10)}T00:00:00.000Z`);

/** "2026-12-31" as the day to pay by: today or later, within a year. Null when none was given. */
const readDueDate = (value, now = new Date()) => {
  if (value === undefined || value === null || value === '') return null;
  const wrong = () => refuse(400, 'INVALID_DUE_DATE', 'Choose a day from today, within a year.');
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw wrong();
  const day = new Date(`${value}T00:00:00.000Z`);
  if (Number.isNaN(day.getTime()) || day.toISOString().slice(0, 10) !== value) throw wrong();
  const today = dayOf(now);
  if (day < today || day.getTime() > today.getTime() + 366 * DAY_MS) throw wrong();
  return day;
};

// % and _ mean something to ILIKE, and somebody may type them.
const like = (word) => `%${word.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

/** People this shop has dealt with: [{ id, name, username, profilePictureUrl, lastAt }]. */
const people = async (db, { businessProfileId, word }) => {
  const q = String(word ?? '').trim().slice(0, 60);
  const rows = await db.$queryRaw`
    SELECT u.id, u.username, u."displayName", u."profilePictureUrl", seen.at AS "lastAt"
      FROM (
        SELECT who, MAX(at) AS at FROM (
          SELECT "customerId" AS who, "createdAt" AS at FROM "BusinessInvoice" WHERE "businessProfileId" = ${businessProfileId}
          UNION ALL SELECT "customerId", "createdAt" FROM "BusinessOrder" WHERE "businessProfileId" = ${businessProfileId}
          UNION ALL SELECT "customerId", "createdAt" FROM "Reservation" WHERE "businessProfileId" = ${businessProfileId}
          UNION ALL SELECT "customerId", "createdAt" FROM "TransitBooking" WHERE "businessProfileId" = ${businessProfileId}
          UNION ALL SELECT "customerId", "openedAt" FROM "DineInTab" WHERE "businessProfileId" = ${businessProfileId}
          UNION ALL SELECT "participantBId", "lastMessageAt" FROM "BusinessConversation"
            WHERE "businessProfileId" = ${businessProfileId} AND "channel" = 'CUSTOMER_SUPPORT'
        ) dealt WHERE who IS NOT NULL GROUP BY who
      ) seen
      JOIN "User" u ON u.id = seen.who
     WHERE u."isDeleted" = false
       ${q ? Prisma.sql`AND (u.username ILIKE ${like(q)} OR u."displayName" ILIKE ${like(q)} OR u."azamanId" = ${q.toUpperCase()})` : Prisma.empty}
     ORDER BY seen.at DESC, u.id
     LIMIT ${MOST_PEOPLE}`;
  return rows.map(({ displayName, ...row }) => ({ ...row, id: Number(row.id), name: displayName || row.username }));
};

/** What is still to be paid in cedis: { count, ghs, late, lateGhs }. Late is after its day. */
const waiting = async (db, { businessProfileId, now = new Date() }) => {
  const where = { businessProfileId, status: 'SENT', currency: 'GHS' };
  const [all, late] = await Promise.all([where, { ...where, dueDate: { lt: dayOf(now) } }].map((w) => db.businessInvoice.aggregate({
    where: w, _count: { _all: true }, _sum: { billTotalGhs: true },
  })));
  const ghs = (part) => new Prisma.Decimal(part._sum.billTotalGhs ?? 0).toFixed(2);
  return { count: all._count._all, ghs: ghs(all), late: late._count._all, lateGhs: ghs(late) };
};

const lastReminder = (db, invoiceId) => db.auditLog.findFirst({
  where: { targetType: 'BUSINESS_INVOICE', targetId: invoiceId, action: REMINDED },
  orderBy: { createdAt: 'desc' }, select: { createdAt: true },
});

const beingChecked = async (db, invoiceId) => (typeof db.outsidePayment?.count === 'function'
  && await db.outsidePayment.count({ where: { kind: 'INVOICE', billId: invoiceId, status: 'WAITING' } }) > 0);

/** For the shop's page: may it remind now, when it last did, and whether the customer says it is paid. */
const reminderOf = async (db, invoice, { mayManage = false, now = new Date() } = {}) => {
  if (invoice.status !== 'SENT') return { can: false, lastAt: null, toCheck: false };
  const last = await lastReminder(db, invoice.id);
  const rested = !last || now.getTime() - last.createdAt.getTime() >= DAY_MS;
  const toCheck = Boolean(await beingChecked(db, invoice.id));
  return { can: Boolean(mayManage && rested && !toCheck), lastAt: last?.createdAt ?? null, toCheck };
};

/** Answers the invoice to tell the customer about; the row is held, so two at once remind once. */
const remind = async (db, { invoiceId, businessProfileId, actor, now = new Date() }) => db.$transaction(async (tx) => {
  await tx.$queryRaw`SELECT id FROM "BusinessInvoice" WHERE id = ${String(invoiceId)} AND "businessProfileId" = ${businessProfileId} FOR UPDATE`;
  const invoice = await tx.businessInvoice.findFirst({
    where: { id: String(invoiceId), businessProfileId },
    select: { id: true, invoiceRef: true, status: true, customerId: true, currency: true, billTotalGhs: true, billTotalUsdc: true, dueDate: true },
  });
  if (!invoice) throw refuse(404, 'INVOICE_NOT_FOUND', 'Invoice not found.');
  if (invoice.status !== 'SENT') throw refuse(409, 'INVOICE_STATE_CHANGED', 'Nothing is waiting to be paid on this invoice.');
  if (await beingChecked(tx, invoice.id)) throw refuse(409, 'PAYMENT_TO_CHECK', 'They say they paid this. Look at their payment first.');
  const last = await lastReminder(tx, invoice.id);
  if (last && now.getTime() - last.createdAt.getTime() < DAY_MS) {
    throw refuse(409, 'REMINDED_ALREADY', 'They were reminded in the last 24 hours. Try again tomorrow.');
  }
  await audit(tx, {
    actorId: actor?.id, actorName: actor?.name, ipAddress: actor?.ip,
    action: REMINDED, targetType: 'BUSINESS_INVOICE', targetId: invoice.id,
    metadata: { businessProfileId, invoiceRef: invoice.invoiceRef, customerId: invoice.customerId },
  }, { throwOnError: true });
  return invoice;
}, { maxWait: 15000, timeout: 20000 });

const INTERVALS = Object.freeze(['DAILY', 'WEEKLY', 'MONTHLY', 'QUARTERLY', 'YEARLY']);
const MONTHS = Object.freeze({ MONTHLY: 1, QUARTERLY: 3, YEARLY: 12 });

/** The next time after `from`. The end of a month stays one: 31 January, then 28 February. */
const nextTime = (interval, from) => {
  if (interval === 'DAILY') return new Date(from.getTime() + DAY_MS);
  if (interval === 'WEEKLY') return new Date(from.getTime() + 7 * DAY_MS);
  const next = new Date(from);
  const day = next.getUTCDate();
  next.setUTCDate(1);
  next.setUTCMonth(next.getUTCMonth() + MONTHS[interval]);
  next.setUTCDate(Math.min(day, new Date(Date.UTC(next.getUTCFullYear(), next.getUTCMonth() + 1, 0)).getUTCDate()));
  return next;
};

const pick = (row, names) => Object.fromEntries(names.map((name) => [name, row[name]]));

/**
 * The copies that are due, each a draft with the money as it is stored on the
 * invoice it repeats. The date is moved on in the same transaction that makes
 * the copy and only while it is still the date that was read, so two at once
 * make one. After a long stop one copy is made, not one for every time missed.
 */
const makeRepeats = async (db, { businessProfileId = null, now = new Date(), limit = 200 } = {}) => {
  const due = await db.businessInvoice.findMany({
    where: {
      ...(businessProfileId ? { businessProfileId } : {}), isRecurring: true, recurringInterval: { in: [...INTERVALS] },
      recurringNextDate: { lte: now }, status: { in: ['PAID', 'SENT'] },
    },
    include: { lineItems: true, taxLines: true }, orderBy: { recurringNextDate: 'asc' }, take: limit,
  });
  const made = [];
  const copyOf = async (template) => {
    let next = nextTime(template.recurringInterval, template.recurringNextDate);
    while (next <= now) next = nextTime(template.recurringInterval, next);
    const invoiceRef = await newBillNumber((ref) => db.businessInvoice.findUnique({ where: { invoiceRef: ref } }), { now });
    return db.$transaction(async (tx) => {
      const claim = await tx.businessInvoice.updateMany({
        where: { id: template.id, isRecurring: true, recurringNextDate: template.recurringNextDate }, data: { recurringNextDate: next },
      });
      if (claim.count !== 1) return null;
      const days = template.dueDate ? Math.max(0, Math.round((template.dueDate - dayOf(template.createdAt)) / DAY_MS)) : null;
      return tx.businessInvoice.create({
        data: {
          ...pick(template, ['businessProfileId', 'locationId', 'customerId', 'currency', 'subtotalGhs', 'taxTotalGhs', 'billTotalGhs',
            'subtotalUsdc', 'taxTotalUsdc', 'billTotalUsdc', 'businessNote']),
          invoiceRef, status: 'DRAFT', recurringParentId: template.id,
          dueDate: days === null ? null : new Date(dayOf(now).getTime() + days * DAY_MS),
          lineItems: { create: template.lineItems.map((l) => pick(l, ['description', 'quantity', 'unitPriceGhs', 'lineTotalGhs', 'unitPrice', 'lineTotal'])) },
          taxLines: { create: template.taxLines.map((t) => pick(t, ['name', 'type', 'value', 'computedAmountGhs', 'computedAmount'])) },
        },
        select: { id: true, invoiceRef: true, businessProfileId: true, customer: { select: { username: true, displayName: true } } },
      });
    }, { maxWait: 15000, timeout: 20000 });
  };
  for (const template of due) {
    try {
      const copy = await copyOf(template);
      if (copy) made.push(copy);
    } catch (err) {
      // One that cannot be copied does not hold up everybody else's; a shop that
      // asked for its own hears it.
      if (businessProfileId) throw err;
      logger.error(`[INVOICES] ${template.id} was not repeated: ${err.message}`);
    }
  }
  return made;
};

/** Every hour: the copies that are due, and whoever may send them is told. */
const repeatAll = async (app, { now = new Date() } = {}) => {
  const made = await makeRepeats(app.get('prisma'), { now });
  const { tellBusiness } = require('../tellBusiness');
  for (const invoice of made) {
    await tellBusiness(app, {
      businessProfileId: invoice.businessProfileId, rights: ['invoices.manage'],
      title: 'An invoice is ready to send',
      body: `The next invoice for ${invoice.customer?.displayName || invoice.customer?.username || 'a customer'} is made. Look at it and send it.`,
      opens: 'INVOICE', ids: { invoiceId: invoice.id },
    });
  }
  return { made: made.length };
};

module.exports = { readDueDate, dayOf, people, waiting, reminderOf, remind, INTERVALS, nextTime, makeRepeats, repeatAll };
