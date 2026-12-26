// =============================================================================
// AZAMAN — BUSINESS INVOICE SERVICE (Discovery Sprint, 2026-06-20)
//
// The financial heart of the invoice feature. Invoice settlement is INSTANT,
// not escrowed. payInvoice mirrors peerTransferController.sendFunds exactly:
//   • idempotency anchored on invoice.payTxHash
//   • a single $transaction with { decrement } / { increment }
//   • two signed TransactionHistory rows (payer −, payee +)
//   • a profit log + SystemProfitFees bump when fee > 0
// Socket emits + notifications happen in the controller AFTER commit — never
// inside the $transaction.
// =============================================================================
'use strict';
const { Prisma } = require('@prisma/client');
const ledger = require('./ledgerService');
// r39/P0 — EXACT MONEY: invoice creation now runs on the exact-decimal
// business tax/line authority (Prisma.Decimal end-to-end, deliberate HALF_UP
// 8dp storage quantization). The legacy float/6dp invoiceMath path is
// retired from this financial rail.
const { computeLineItemsExact, computeTaxLinesExact, parseExactDecimal, quantize8 } = require('../utils/exactInvoiceMath');
const { newBillNumber } = require('./billNumber');
const { refuseSecondPayment } = require('./outsidePayments/record');
const { emitWebhookEvent } = require('./webhookEmitter');

// r39/P0 — strict exact-decimal parse for client-supplied payment money.
// Same canonical entry contract as POS/dine-in: no exponent strings, no
// padding, no NaN/Infinity, no >8dp fractional floats.
const _parseMoneyStrict = (value, label) => {
  if (value === null || value === undefined || value === '') return new Prisma.Decimal(0);
  if (typeof value === 'string' && value !== value.trim()) {
    throw new Error(`${label}: whitespace-padded values are rejected.`);
  }
  try {
    return parseExactDecimal(value, label);
  } catch (e) {
    throw new Error(`${label} must be a finite non-negative exact decimal (<= 8 decimals, no exponent, no padding).`);
  }
};

// A branch or table named on an invoice is the shop's own.
const _placeIsOurs = async (prisma, { businessProfileId, locationId, tableId }) => {
  const refuse = (message) => { throw Object.assign(new Error(message), { status: 400, code: 'PLACE_NOT_FOUND' }); };
  if (locationId && !(await prisma.businessLocation.findFirst({ where: { id: String(locationId), businessProfileId }, select: { id: true } }))) {
    refuse('Choose one of your branches.');
  }
  if (tableId && !(await prisma.businessTable.findFirst({ where: { id: String(tableId), location: { businessProfileId } }, select: { id: true } }))) {
    refuse('Choose one of your tables.');
  }
};

// On the answer of a send that found the invoice already sent: nobody is told twice.
const ALREADY_SENT = Symbol('already sent');
const _already = (invoice) => Object.assign(invoice, { [ALREADY_SENT]: true });

const createInvoice = async (prisma, {
  businessProfileId, customerId, locationId, tableId,
  lineItems, taxLines, businessNote, idempotencyKey, currency = null, dueDate = null,
}) => {
  // `currency` is explicit: 'GHS' bills the customer in cedis at exact 2dp and
  // writes NO USDC amount; null keeps the historical untagged-USDC bill.
  const requestedCurrency = currency == null || currency === '' ? null : String(currency).trim().toUpperCase();
  if (requestedCurrency !== null && !['GHS', 'USDC'].includes(requestedCurrency)) {
    throw new Error('currency must be GHS or USDC.');
  }
  const isGhs = requestedCurrency === 'GHS';
  // A cedi bill settles to the pesewa: quantize every stored figure to 2dp
  // BEFORE persistence, so the invoice, its lines and its taxes agree exactly.
  const q = (d) => (isGhs ? new Prisma.Decimal(d).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP) : d);
  if (!Array.isArray(lineItems) || lineItems.length === 0)
    throw new Error('At least one line item is required.');
  if (lineItems.length > 50)
    throw new Error('Maximum 50 line items per invoice.');

  let effectiveTaxLines = taxLines;
  if (effectiveTaxLines === undefined) {
    const defaultPreset = await prisma.businessTaxPreset.findFirst({
      where: { businessProfileId, isDefault: true },
      orderBy: { createdAt: 'asc' },
      select: { name: true, type: true, value: true },
    });
    effectiveTaxLines = defaultPreset ? [defaultPreset] : [];
  }

  // r39/P0 — exact-decimal computation: every stored monetary field is a
  // Prisma.Decimal produced by exact arithmetic. The tax line `value` column
  // is Decimal(10,4), so a client-supplied spec with more than 4 decimals
  // is refused up-front rather than silently quantized by the column.
  for (const t of (effectiveTaxLines || [])) {
    const v = parseExactDecimal(t.value, `tax value for '${t.name}'`);
    if (v.decimalPlaces() > 4) {
      throw new Error(`Tax value for '${t.name}' supports at most 4 decimal places (Decimal(10,4) column).`);
    }
  }
  const { subtotal: subtotalRaw, lineItems: cleanLineItemsRaw } = computeLineItemsExact(lineItems);
  const { taxTotal: taxTotalRaw, taxLines: cleanTaxLinesRaw } = computeTaxLinesExact(effectiveTaxLines, subtotalRaw);
  const billTotalRaw = subtotalRaw.plus(taxTotalRaw);

  const subtotal = q(subtotalRaw);
  const taxTotal = q(taxTotalRaw);
  const billTotal = q(billTotalRaw);

  // Legacy USDC bills keep their historical fields untouched. A GHS bill carries
  // its money ONLY in the cedi columns, with the USDC columns at zero (they are
  // NOT NULL), and its lines/taxes likewise.
  const subtotalUsdc = isGhs ? new Prisma.Decimal(0) : subtotal;
  const taxTotalUsdc = isGhs ? new Prisma.Decimal(0) : taxTotal;
  const billTotalUsdc = isGhs ? new Prisma.Decimal(0) : billTotal;
  const cleanLineItems = isGhs
    ? cleanLineItemsRaw.map((l) => ({ ...l, unitPriceGhs: q(l.unitPrice), lineTotalGhs: q(l.lineTotal) }))
    : cleanLineItemsRaw;
  const cleanTaxLines = isGhs
    ? cleanTaxLinesRaw.map((t) => ({ ...t, computedAmountGhs: q(t.computedAmount) }))
    : cleanTaxLinesRaw;

  const customer = await prisma.user.findUnique({
    where: { id: customerId },
    select: { id: true, username: true },
  });
  if (!customer) throw new Error('Customer not found.');
  await _placeIsOurs(prisma, { businessProfileId, locationId, tableId });

  const invoiceRef = await newBillNumber((ref) => prisma.businessInvoice.findUnique({ where: { invoiceRef: ref } }));

  const invoice = await prisma.businessInvoice.create({
    data: {
      businessProfileId, customerId, locationId: locationId || null,
      tableId: tableId || null,
      invoiceRef,
      idempotencyKey: idempotencyKey || null,
      status: 'DRAFT',
      currency: isGhs ? 'GHS' : (requestedCurrency === 'USDC' ? 'USDC' : null),
      ...(isGhs
        ? { subtotalGhs: subtotal, taxTotalGhs: taxTotal, billTotalGhs: billTotal }
        : {}),
      subtotalUsdc, taxTotalUsdc, billTotalUsdc,
      businessNote: businessNote ? String(businessNote).slice(0, 500) : null,
      dueDate,
      lineItems: { create: cleanLineItems },
      taxLines: { create: cleanTaxLines },
    },
    include: { lineItems: true, taxLines: true },
  });

  emitWebhookEvent(businessProfileId, 'invoice.created', {
    invoiceId: invoice.id,
    invoiceRef: invoice.invoiceRef,
    customerId,
    currency: invoice.currency || null,
    billTotal: isGhs ? invoice.billTotalGhs : invoice.billTotalUsdc,
    status: invoice.status,
  });

  return invoice;
};

const sendInvoice = async (prisma, { invoiceId, businessProfileId }) => {
  const invoice = await prisma.businessInvoice.findUnique({
    where: { id: invoiceId },
    include: { lineItems: true, taxLines: true },
  });
  if (!invoice) throw new Error('Invoice not found.');
  if (invoice.businessProfileId !== businessProfileId) throw new Error('Not authorized.');
  // Same-target duplicate converges (never an error): the invoice is already
  // in the requested terminal-for-send state — idempotent by construction.
  if (invoice.status === 'SENT') return _already(invoice);
  if (invoice.status !== 'DRAFT') {
    const conflict = new Error(`Cannot send invoice with status ${invoice.status}.`);
    conflict.code = 'INVOICE_STATE_CHANGED';
    throw conflict;
  }

  // §r41 — CONDITIONAL DRAFT → SENT TRANSITION (final-audit: send/void
  // resurrection). The pre-read above is a fast-fail convenience, NOT
  // authority. A concurrent void can commit VOIDED between the read and the
  // write; the old unconditional update resurrected the voided invoice to
  // SENT, after which payInvoice (rightfully) settled money on it. The
  // transition is now a DB-boundary CAS: only a still-DRAFT invoice can be
  // sent; a lost claim converges (already sent) or raises a typed conflict.
  try {
    return await prisma.businessInvoice.update({
      where: { id: invoiceId, status: 'DRAFT' },
      data: { status: 'SENT', sentAt: new Date() },
      include: { lineItems: true, taxLines: true,
        customer: { select: { id: true, username: true, displayName: true, profilePictureUrl: true } } },
    });
  } catch (err) {
    if (err && err.code === 'P2025') {
      const current = await prisma.businessInvoice.findUnique({
        where: { id: invoiceId },
        include: { lineItems: true, taxLines: true,
          customer: { select: { id: true, username: true, displayName: true, profilePictureUrl: true } } },
      });
      if (current && current.status === 'SENT') return _already(current); // idempotent converge
      const conflict = new Error(
        `Cannot send invoice with status ${current ? current.status : 'UNKNOWN'} (changed concurrently).`
      );
      conflict.code = 'INVOICE_STATE_CHANGED';
      throw conflict;
    }
    throw err;
  }
};

const voidInvoice = async (prisma, { invoiceId, businessProfileId }) => {
  const invoice = await prisma.businessInvoice.findUnique({ where: { id: invoiceId } });
  if (!invoice) throw new Error('Invoice not found.');
  if (invoice.businessProfileId !== businessProfileId) throw new Error('Not authorized.');
  // Same-target duplicate converges (never an error): the invoice is
  // already voided — idempotent by construction.
  if (invoice.status === 'VOIDED') return invoice;
  if (!['DRAFT','SENT'].includes(invoice.status)) {
    const conflict = new Error(`Cannot void invoice with status ${invoice.status}.`);
    conflict.code = invoice.status === 'PAID' ? 'INVOICE_ALREADY_PAID' : 'INVOICE_STATE_CHANGED';
    throw conflict;
  }

  // §r41 — CONDITIONAL VOID TRANSITION (final-audit: send/void resurrection).
  // A concurrent payment commits PAID (+payTxHash, money settled) between
  // the stale read and the old unconditional write — which would overwrite
  // PAID with VOIDED after the money had already moved. The void is now a
  // DB-boundary CAS on DRAFT/SENT; a lost claim converges (already voided)
  // or raises a typed conflict and never touches the settled state.
  try {
    return await prisma.businessInvoice.update({
      where: { id: invoiceId, status: { in: ['DRAFT', 'SENT'] } },
      data: { status: 'VOIDED', voidedAt: new Date() },
    });
  } catch (err) {
    if (err && err.code === 'P2025') {
      const current = await prisma.businessInvoice.findUnique({ where: { id: invoiceId } });
      if (current && current.status === 'VOIDED') return current; // idempotent converge
      const conflict = new Error(
        `Cannot void invoice with status ${current ? current.status : 'UNKNOWN'} (changed concurrently).`
      );
      conflict.code = current && current.status === 'PAID'
        ? 'INVOICE_ALREADY_PAID' : 'INVOICE_STATE_CHANGED';
      throw conflict;
    }
    throw err;
  }
};

const payInvoice = async (prisma, {
  invoiceId, customerId, tipUsdc, customerNote, customerCoveredFee,
}) => {
  // r39/P0 — exact-decimal payment arithmetic. The bill, tip, fee, customer
  // total and business share are Prisma.Decimal end-to-end; the fee is the
  // DELIBERATE HALF_UP 8dp quantization of an exact percentage product.
  const tip = _parseMoneyStrict(tipUsdc, 'tipUsdc');
  const coveredFee = !!customerCoveredFee;

  const invoice = await prisma.businessInvoice.findUnique({
    where: { id: invoiceId },
    include: { businessProfile: { select: { userId: true, businessName: true } } },
  });
  if (!invoice) throw new Error('Invoice not found.');
  if (invoice.customerId !== customerId) throw new Error('Not authorized to pay this invoice.');

  // A cedi bill has no USDC amount to debit, and this rail moves USDC. Charging
  // it would have to invent a rate and then record cedis as dollars, so it is
  // refused with a typed code instead. Cash handed to the merchant settles
  // through the dine-in cash-close path, which records native cedis; a GHS
  // platform rail is a separate piece of work.
  if (invoice.currency === 'GHS') {
    const refusal = new Error('This invoice is in cedis; there is no GHS invoice payment rail yet.');
    refusal.code = 'GHS_PAYMENT_RAIL_UNAVAILABLE';
    throw refusal;
  }

  if (invoice.payTxHash) {
    return { invoice, customerPays: Number(invoice.customerPaidUsdc.toFixed(8)), alreadyPaid: true };
  }
  if (invoice.status !== 'SENT') throw new Error(`Invoice cannot be paid from status ${invoice.status}.`);

  // r39/P0 — Decimal(6,4) fee percentage parsed exactly (never Number()).
  const settings = await prisma.globalSettings.findUnique({ where: { id: 1 } });
  const feePct = new Prisma.Decimal(settings?.businessInvoiceFeePct ?? '0.015');
  const billPlusTip = new Prisma.Decimal(invoice.billTotalUsdc).plus(tip);
  // Exact percentage product, then the deliberate 8dp storage quantization.
  const fee = quantize8(billPlusTip.times(feePct));

  // All three are exact 8dp decimals — no further rounding is possible.
  let customerPays, businessReceives;
  if (coveredFee) {
    customerPays = billPlusTip.plus(fee);
    businessReceives = billPlusTip;
  } else {
    customerPays = billPlusTip;
    businessReceives = billPlusTip.minus(fee);
  }

  const businessOwnerUserId = invoice.businessProfile.userId;
  const payTxHash = `INV_PAY_${invoiceId}`;

  try {
    const result = await prisma.$transaction(async (tx) => {
      const claim = await tx.businessInvoice.updateMany({
        where: { id: invoiceId, status: 'SENT', payTxHash: null },
        data: { payTxHash },
      });
      if (claim.count !== 1) {
        throw new Error('INVOICE_ALREADY_PAID');
      }
      await refuseSecondPayment(tx, 'INVOICE', invoiceId);

      // The balance mutation itself is the concurrency guard. A read-then-
      // unconditional decrement is unsafe when the same customer pays two
      // different invoices concurrently: both transactions can observe the
      // same balance and both can subtract. This conditional UPDATE serializes
      // on the user row and only one claim succeeds when funds are exhausted.
      const balanceClaim = await tx.user.updateMany({
        where: { id: customerId, availableBalance: { gte: customerPays } },
        data: { availableBalance: { decrement: customerPays } },
      });
      if (balanceClaim.count !== 1) {
        throw new Error('INSUFFICIENT_FUNDS');
      }

      await tx.user.update({
        where: { id: businessOwnerUserId },
        data: { availableBalance: { increment: businessReceives } },
      });
      if (fee.gt(new Prisma.Decimal(0))) {
        await tx.systemProfitFees.upsert({
          where: { id: 1 },
          update: { balance: { increment: fee } },
          create: { id: 1, balance: fee },
        });
        await tx.adminProfitLog.create({ data: {
          source: 'BUSINESS_INVOICE_FEE',
          amountUsdc: fee,
          relatedTxId: payTxHash,
        }});
      }
      const updated = await tx.businessInvoice.update({
        where: { id: invoiceId },
        data: {
          status: 'PAID', paidAt: new Date(),
          tipUsdc: tip, customerCoveredFee: coveredFee,
          feeUsdc: fee, customerPaidUsdc: customerPays,
          customerNote: customerNote ? String(customerNote).slice(0, 500) : null,
        },
        include: { lineItems: true, taxLines: true,
          businessProfile: { select: { userId: true, businessName: true, bizId: true } } },
      });
      const payerHistory = await tx.transactionHistory.create({ data: {
        userId: customerId,
        type: 'BUSINESS_INVOICE_PAYMENT',
        amountUsdc: customerPays.neg(),
        feeUsdc: coveredFee ? fee : new Prisma.Decimal(0),
        txHash: `${payTxHash}_PAYER`,
        status: 'COMPLETED',
      }});

      // §P.4 AUTHORITATIVE LEDGER — invoice settlement, same transaction,
      // idempotent on the invoice's DB-unique payTxHash (the conditional
      // claim above guarantees exactly one payer wins):
      //   D user:{customer}:liability — customer pays bill + tip (+ fee
      //                                 when customer covered it)
      //   C user:{businessOwner}:liability — business receives its share
      //   C equity:treasury — invoice fee realized (mirrors the
      //                       SystemProfitFees increment above)
      // Any float-rounding residual between the stored legs is absorbed by
      // revenue:fees so the posting balances EXACTLY without minting value.
      {
        // r39/P0 — all three legs are already exact Prisma.Decimal values
        // straight from the payment arithmetic; the posting is exact by
        // construction and the residual check below is now a pure invariant
        // (it must always be zero — 8dp − 8dp − 8dp).
        const debit = customerPays;
        const share = businessReceives;
        const feeExact = fee;
        const residual = debit.minus(share).minus(feeExact);
        const lines = [
          { account: `user:${customerId}:liability`, debit: debit.toFixed(8) },
          { account: `user:${businessOwnerUserId}:liability`, credit: share.toFixed(8) },
        ];
        if (!feeExact.isZero()) {
          lines.push({ account: 'equity:treasury', credit: feeExact.toFixed(8) });
        }
        if (!residual.isZero()) {
          const residualStr = residual.abs().toFixed(8);
          if (residual.isPositive()) lines.push({ account: 'revenue:fees', credit: residualStr });
          else lines.push({ account: 'revenue:fees', debit: residualStr });
        }
        await ledger.post(tx, {
          idempotencyKey: `ledger:invoice:pay:${payTxHash}`,
          entryType: 'BUSINESS_PAYMENT',
          description: 'Business invoice paid — liability moved customer→business, fee realized',
          userId: customerId,
          relatedEntity: 'businessInvoice',
          relatedEntityId: invoiceId,
          metadata: {
            tipUsdc: tip.toFixed(8),
            feeUsdc: feeExact.toFixed(8),
            coveredFee,
            residual: residual.toFixed(8),
            payerHistoryId: payerHistory.id,
          },
          lines,
        });
      }
      await tx.transactionHistory.create({ data: {
        userId: businessOwnerUserId,
        type: 'BUSINESS_INVOICE_RECEIPT',
        amountUsdc: businessReceives,
        feeUsdc: coveredFee ? new Prisma.Decimal(0) : fee,
        txHash: `${payTxHash}_PAYEE`,
        status: 'COMPLETED',
      }});
      return updated;
    });

    // Wire serialization at the response boundary only — the internal
    // authority stayed Decimal through the entire settlement.
    return {
      invoice: result,
      customerPays: Number(customerPays.toFixed(8)),
      businessReceives: Number(businessReceives.toFixed(8)),
      fee: Number(fee.toFixed(8)),
    };
  } catch (err) {
    if (err.message === 'INVOICE_ALREADY_PAID') {
      const paidInvoice = await prisma.businessInvoice.findUnique({
        where: { id: invoiceId },
        include: { businessProfile: { select: { userId: true, businessName: true, bizId: true } } },
      });
      if (paidInvoice?.payTxHash) {
        return {
          invoice: paidInvoice,
          customerPays: Number(paidInvoice.customerPaidUsdc.toFixed(8)),
          alreadyPaid: true,
        };
      }
    }
    throw err;
  }
};

// The shop as an invoice names it, with its own colour (null when it has none)
// as services/transitSearchService.js sends an operator's.
const SHOP_COLOURS = { brandAccentColor: true, adAccentColor: true };
const withShopColour = (invoice) => {
  if (!invoice?.businessProfile) return invoice;
  const { brandAccentColor, adAccentColor, ...shop } = invoice.businessProfile;
  return { ...invoice, businessProfile: { ...shop, accentColor: brandAccentColor || adAccentColor || null } };
};

const getInvoice = async (prisma, { invoiceId }) => {
  const invoice = await prisma.businessInvoice.findUnique({
    where: { id: invoiceId },
    include: {
      lineItems: true,
      taxLines: true,
      review: true,
      customer: { select: { id: true, username: true, displayName: true, profilePictureUrl: true } },
      businessProfile: { select: { id: true, bizId: true, businessName: true, isTesting: true, logoUrl: true, ...SHOP_COLOURS } },
      location: { select: { id: true, label: true, address: true } },
      table: { select: { id: true, label: true } },
    },
  });
  return withShopColour(invoice);
};

const STATUSES = Object.freeze(['DRAFT', 'SENT', 'PAID', 'VOIDED']);
const listInvoicesForBusiness = async (prisma, { businessProfileId, status, limit, cursor, word }) => {
  const take = Math.min(Math.max(parseInt(limit, 10) || 20, 1), 50);
  const where = { businessProfileId };
  if (status) {
    if (!STATUSES.includes(status)) throw Object.assign(new Error('status must be DRAFT, SENT, PAID or VOIDED.'), { status: 400, code: 'INVALID_STATUS' });
    where.status = status;
  }
  const q = typeof word === 'string' ? word.trim().slice(0, 60) : '';
  if (q) {
    const contains = { contains: q, mode: 'insensitive' };
    where.OR = [{ invoiceRef: contains }, { customer: { username: contains } }, { customer: { displayName: contains } }];
  }
  const invoices = await prisma.businessInvoice.findMany({
    where, take: take + 1,
    orderBy: { createdAt: 'desc' },
    include: {
      customer: { select: { id: true, username: true, displayName: true, profilePictureUrl: true } },
      location: { select: { label: true } },
      table: { select: { label: true } },
    },
    ...(cursor ? { cursor: { id: String(cursor) }, skip: 1 } : {}),
  });
  const hasMore = invoices.length > take;
  return { invoices: invoices.slice(0, take), hasMore, nextCursor: hasMore ? invoices[take-1].id : null };
};

const listInvoicesForCustomer = async (prisma, { customerId, status, limit, cursor }) => {
  const take = Math.min(parseInt(limit, 10) || 20, 50);
  const where = { customerId, status: status || { in: ['SENT','PAID'] } };
  const invoices = await prisma.businessInvoice.findMany({
    where, take: take + 1,
    orderBy: { createdAt: 'desc' },
    include: {
      lineItems: true, taxLines: true,
      businessProfile: { select: { bizId: true, businessName: true, isTesting: true, logoUrl: true, ...SHOP_COLOURS } },
      location: { select: { label: true, address: true } },
      table: { select: { label: true } },
    },
    ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
  });
  const hasMore = invoices.length > take;
  return { invoices: invoices.slice(0, take).map(withShopColour), hasMore, nextCursor: hasMore ? invoices[take-1].id : null };
};

const lookupCustomerByAzamanId = async (prisma, { azamanId }) => {
  if (!azamanId || !String(azamanId).trim()) return null;
  return prisma.user.findUnique({
    where: { azamanId: String(azamanId).trim() },
    select: { id: true, username: true, displayName: true, profilePictureUrl: true, azamanId: true },
  });
};

/** True when the send that answered this invoice found it already sent. */
const wasAlreadySent = (invoice) => Boolean(invoice && invoice[ALREADY_SENT]);

module.exports = { createInvoice, sendInvoice, wasAlreadySent, voidInvoice, payInvoice,
  getInvoice, listInvoicesForBusiness, listInvoicesForCustomer, lookupCustomerByAzamanId };