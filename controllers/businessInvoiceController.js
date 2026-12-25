// controllers/businessInvoiceController.js
// =============================================================================
// AZAMAN — BUSINESS INVOICE CONTROLLER (Discovery Sprint, 2026-06-20)
//
// HTTP layer for the instant-settlement invoice feature + customer reviews.
// Socket emits and notifications fire via setImmediate AFTER the service's
// $transaction commits — never inside it. Mirrors the escrow / peer-transfer
// conventions: prisma/io/emitBalanceUpdate/notificationService from req.app.
// =============================================================================
'use strict';
const logger = require('../src/config/logger');
const { cediTextFor, billText } = require('../services/merchantCediText');
const invoiceSvc = require('../services/businessInvoiceService');
const invoiceCreationBoundary = require('../services/businessInvoiceCreationBoundary');
const reviewSvc  = require('../services/businessReviewService');
const emailSvc   = require('../services/emailService');
const outsidePayment = require('../services/invoiceOutsidePaymentService');
const desk = require('../services/businessOS/invoiceDesk');

// The business the caller acts for (services/businessActor): the owner, or
// staff with invoices.view (read), invoices.manage (create, send, email,
// look up customers) or invoices.void (void).
const INVOICE_READ = ['invoices.view', 'invoices.manage'];
const INVOICE_WORK = ['invoices.manage'];
const INVOICE_VOID = ['invoices.void'];
const _ownedProfile = async (prisma, user, anyOf = INVOICE_WORK) => {
  const { resolveBusinessActor, actorProfile } = require('../services/businessActor');
  if (!(await resolveBusinessActor(prisma, user))) {
    throw Object.assign(new Error('No business profile found.'), { status: 404 });
  }
  const p = await actorProfile(prisma, user, anyOf);
  if (!p) throw Object.assign(new Error('You do not have permission for this.'), { status: 403 });
  if (p.isSuspended) {
    throw Object.assign(
      new Error('Your business account is suspended. Contact support.'),
      { status: 403 }
    );
  }
  return p;
};
const _err = (res, err) => {
  // What the database says about itself is for the log, not for a person.
  if (!err.status && (/^P\d{4}$/.test(err.code || '') || /^Prisma/.test(err.name || ''))) {
    logger.error({ err }, '[invoice]');
    return res.status(500).json({ success: false, message: 'This did not work. Try again.' });
  }
  return res.status(err.status || 400).json({
    success: false, message: err.message, ...(err.status && err.code ? { code: err.code } : {}),
  });
};

// POST /api/business/invoices — create a DRAFT invoice
exports.createInvoice = async (req, res) => {
  const prisma = req.app.get("prisma");
  try {
    const profile = await _ownedProfile(prisma, req, INVOICE_WORK);
    const { customerId, locationId, tableId, lineItems, taxLines, businessNote, idempotencyKey: bodyIdempotencyKey } = req.body;
    // The bill's currency: 'GHS' bills in cedis (the figures sent are cedis),
    // 'USDC' or nothing keeps the USDC bill. It used to be dropped here, so a
    // cedi invoice was saved as USDC carrying cedi figures.
    const rawCurrency = req.body.currency;
    let currency = null;
    if (rawCurrency !== undefined && rawCurrency !== null && rawCurrency !== '') {
      currency = typeof rawCurrency === 'string' ? rawCurrency.trim().toUpperCase() : null;
      if (currency !== 'GHS' && currency !== 'USDC') {
        return res.status(400).json({ success: false, message: 'currency must be GHS or USDC.' });
      }
    }
    const headerIdempotencyKey = req.get('Idempotency-Key');
    const hasHeaderIdempotencyKey = headerIdempotencyKey !== undefined && headerIdempotencyKey !== null;
    const normalizedHeader = hasHeaderIdempotencyKey ? String(headerIdempotencyKey).trim() : null;
    const normalizedBody = bodyIdempotencyKey == null ? null : String(bodyIdempotencyKey).trim();
    if (hasHeaderIdempotencyKey && !normalizedHeader) {
      return res.status(400).json({ success: false, message: 'Idempotency-Key header cannot be blank.' });
    }
    if (normalizedHeader && normalizedBody && normalizedHeader !== normalizedBody) {
      return res.status(400).json({ success: false, message: 'Idempotency-Key header does not match body idempotencyKey.' });
    }
    const idempotencyKey = hasHeaderIdempotencyKey ? normalizedHeader : normalizedBody;
    if (!Number.isSafeInteger(Number(customerId)) || Number(customerId) <= 0) return res.status(400).json({ success: false, message: "customerId required." });
    const dueDate = desk.readDueDate(req.body.dueDate);
    const result = await invoiceCreationBoundary.createInvoice(prisma, {
      businessProfileId: profile.id, customerId: Number(customerId), locationId, tableId,
      lineItems, taxLines, businessNote, idempotencyKey, currency, dueDate,
    });
    return res.status(result.replayed ? 200 : 201).json({
      success: true,
      invoice: result.invoice,
      ...(result.replayed ? { replayed: true } : {}),
    });
  } catch (err) { return _err(res, err); }
};

// GET /api/business/invoices/people?q= — who this shop has dealt with, to bill without a number
exports.listPeople = async (req, res) => {
  const prisma = req.app.get("prisma");
  try {
    const profile = await _ownedProfile(prisma, req, INVOICE_WORK);
    return res.json({ success: true, people: await desk.people(prisma, { businessProfileId: profile.id, word: req.query.q }) });
  } catch (err) { return _err(res, err); }
};

// GET /api/business/customers/lookup?azamanId=AZM-XXXXXX
exports.lookupCustomer = async (req, res) => {
  const prisma = req.app.get("prisma");
  try {
    await _ownedProfile(prisma, req, INVOICE_WORK); // must own a business to use this
    const customer = await invoiceSvc.lookupCustomerByAzamanId(prisma, { azamanId: req.query.azamanId });
    if (!customer) return res.status(404).json({ success: false, message: 'Customer not found.' });
    return res.json({ success: true, customer });
  } catch (err) { return _err(res, err); }
};

// GET /api/business/invoices — list this business's invoices (owner only)
exports.listInvoices = async (req, res) => {
  const prisma = req.app.get("prisma");
  try {
    const profile = await _ownedProfile(prisma, req, INVOICE_READ);
    const result = await invoiceSvc.listInvoicesForBusiness(prisma, {
      businessProfileId: profile.id,
      status: req.query.status,
      limit: req.query.limit,
      cursor: req.query.cursor,
      word: req.query.q,
    });
    return res.json({ success: true, ...result });
  } catch (err) { return _err(res, err); }
};

// GET /api/business/invoices/lookup/:azmId — resolve an AZM-ID to customer info
exports.lookupByAzmId = async (req, res) => {
  const prisma = req.app.get("prisma");
  try {
    await _ownedProfile(prisma, req, INVOICE_WORK);
    const { azmId } = req.params;
    if (!azmId || !azmId.startsWith("AZM-")) {
      return res.status(400).json({ success: false, message: "Valid AZM-ID required (AZM-XXXXXXXXX)." });
    }
    const customer = await prisma.user.findUnique({
      where: { azamanId: azmId },
      select: {
        id: true, username: true, displayName: true,
        profilePictureUrl: true, azamanId: true
      }
    });
    if (!customer) return res.status(404).json({ success: false, message: "Customer not found." });
    return res.json({ success: true, customer });
  } catch (err) { return _err(res, err); }
};

// GET /api/business/invoices/:invoiceId
exports.getInvoice = async (req, res) => {
  const prisma = req.app.get("prisma");
  try {
    const invoice = await invoiceSvc.getInvoice(prisma, { invoiceId: req.params.invoiceId });
    if (!invoice) return res.status(404).json({ success: false, message: 'Invoice not found.' });
    // Authorize: the customer, or the business (owner or staff with an
    // invoice right).
    if (invoice.customerId !== req.user.id) {
      const { resolveBusinessActor, hasPermission } = require('../services/businessActor');
      const actor = await resolveBusinessActor(prisma, req, { anyOf: INVOICE_READ });
      if (!actor || actor.businessProfileId !== invoice.businessProfileId) {
        return res.status(403).json({ success: false, message: 'Not authorized.' });
      }
      // What the shop may record about a payment made to it directly. Never
      // sent to the customer: the note is the shop's own.
      const mayManage = hasPermission(actor.permissions, INVOICE_WORK);
      const paidOutside = await outsidePayment.describeForShop(prisma, invoice, { mayManage });
      const reminder = await desk.reminderOf(prisma, invoice, { mayManage });
      return res.json({ success: true, invoice, outsidePayment: paidOutside, reminder });
    }
    return res.json({ success: true, invoice });
  } catch (err) { return _err(res, err); }
};

// POST /api/business/invoices/:invoiceId/send
exports.sendInvoice = async (req, res) => {
  const prisma = req.app.get("prisma");
  const io = req.app.get("socketio");
  try {
    const profile = await _ownedProfile(prisma, req, INVOICE_WORK);
    const invoice = await invoiceSvc.sendInvoice(prisma, {
      invoiceId: req.params.invoiceId, businessProfileId: profile.id,
    });
    const isCedi = invoice.currency === 'GHS';
    const total = billText(invoice);
    if (invoiceSvc.wasAlreadySent(invoice)) return res.json({ success: true, invoice });
    // Fire-and-forget notifications AFTER transaction commits
    setImmediate(() => {
      try {
        const notificationService = req.app.get("notificationService");
        if (notificationService) {
          notificationService.sendNotification({
            userId: invoice.customerId,
            title: '🧾 New Bill',
            body: total ? `${profile.businessName} sent you a bill for ${total}` : `${profile.businessName} sent you a bill`,
            category: 'GENERAL',
            actionPayload: { action: 'OPEN_INVOICE', invoiceId: invoice.id, route: `/bills/${invoice.id}` },
          });
        }
        if (io) io.to(`user_${invoice.customerId}`).emit('invoice_received', {
          invoiceId: invoice.id,
          invoiceRef: invoice.invoiceRef,
          businessName: profile.businessName,
          currency: isCedi ? 'GHS' : 'USDC',
          billTotalGhs: isCedi && invoice.billTotalGhs != null ? Number(invoice.billTotalGhs).toFixed(2) : null,
          billTotalUsdc: isCedi ? null : Number(invoice.billTotalUsdc),
        });
      } catch (e) { logger.error({ err: e }, '[invoice/send] notification error'); }
    });
    return res.json({ success: true, invoice });
  } catch (err) { return _err(res, err); }
};



// POST /api/business/invoices/:invoiceId/remind — ask the customer once more, once a day at most
exports.remindInvoice = async (req, res) => {
  const prisma = req.app.get("prisma");
  try {
    const profile = await _ownedProfile(prisma, req, INVOICE_WORK);
    const invoice = await desk.remind(prisma, {
      invoiceId: req.params.invoiceId, businessProfileId: profile.id, actor: _actorOf(req),
    });
    const total = billText(invoice);
    const { tellPerson } = require('../services/tellBusiness');
    setImmediate(() => tellPerson(req.app, {
      userId: invoice.customerId,
      title: 'An invoice is waiting',
      body: `${profile.businessName} is waiting for ${total ? `${total} on ` : ''}invoice ${invoice.invoiceRef}.`,
      category: 'GENERAL',
      payload: { action: 'OPEN_INVOICE', invoiceId: invoice.id, route: `/bills/${invoice.id}` },
    }));
    return res.json({ success: true, invoiceId: invoice.id, reminder: { can: false, lastAt: new Date().toISOString(), toCheck: false } });
  } catch (err) { return _err(res, err); }
};

// POST /api/business/invoices/:invoiceId/email — email invoice to customer
exports.emailInvoice = async (req, res) => {
  const prisma = req.app.get("prisma");
  try {
    const profile = await _ownedProfile(prisma, req, INVOICE_WORK);
    const { email } = req.body;
    const invoice = await invoiceSvc.getInvoice(prisma, { invoiceId: req.params.invoiceId });
    if (!invoice) return res.status(404).json({ success: false, message: 'Invoice not found.' });
    if (invoice.businessProfileId !== profile.id) {
      return res.status(403).json({ success: false, message: 'Not authorized.' });
    }

    // Determine recipient email
    const customer = await prisma.user.findUnique({
      where: { id: invoice.customerId },
      select: { email: true, displayName: true, username: true },
    });
    const recipientEmail = email || customer?.email;
    if (!recipientEmail) {
      return res.status(400).json({ success: false, message: 'No email address available for this customer.' });
    }
    if (emailSvc.provider === 'mock' && process.env.NODE_ENV === 'production') {
      return res.status(503).json({ success: false, code: 'EMAIL_NOT_OPEN', message: 'Email is not open yet. The customer sees this bill in Azaman, or you can share its link.' });
    }

    // Build email content
    const invoiceUrl = `${process.env.FRONTEND_URL || 'https://azaman.me'}/bills/${invoice.id}`;
    const { html, text } = emailSvc.buildInvoiceEmail({
      businessName: profile.businessName,
      customerName: customer?.displayName || customer?.username || 'there',
      invoiceRef: invoice.invoiceRef,
      currency: invoice.currency,
      billTotal: invoice.currency === 'GHS' ? invoice.billTotalGhs : invoice.billTotalUsdc,
      lineItems: invoice.lineItems,
      dueDate: invoice.dueDate,
      invoiceUrl,
    });

    // Fire-and-forget email
    setImmediate(async () => {
      try {
        await emailSvc.send({
          to: recipientEmail,
          subject: `Invoice from ${profile.businessName} — ${invoice.invoiceRef}`,
          html,
          text,
          replyTo: profile.contactEmail,
        });
        logger.info({ invoiceId: invoice.id }, '[invoice/email] sent');
      } catch (e) {
        logger.error({ err: e, invoiceId: invoice.id }, '[invoice/email] failed');
      }
    });

    return res.json({ success: true, message: `Invoice emailed to ${recipientEmail}` });
  } catch (err) { return _err(res, err); }
};

// POST /api/business/invoices/:invoiceId/void
exports.voidInvoice = async (req, res) => {
  const prisma = req.app.get("prisma");
  const io = req.app.get("socketio");
  try {
    const profile = await _ownedProfile(prisma, req, INVOICE_VOID);
    const invoice = await invoiceSvc.voidInvoice(prisma, {
      invoiceId: req.params.invoiceId, businessProfileId: profile.id,
    });
    setImmediate(() => {
      if (io) io.to(`user_${invoice.customerId}`).emit('invoice_voided', { invoiceId: invoice.id });
    });
    return res.json({ success: true, invoice });
  } catch (err) { return _err(res, err); }
};

const _refuse = (res, err) => {
  if (!err.status) {
    logger.error({ err }, '[invoice/outside-payment]');
    return res.status(500).json({ success: false, message: 'This could not be saved. Try again.' });
  }
  return res.status(err.status).json({ success: false, ...(err.code ? { code: err.code } : {}), message: err.message });
};
const _actorOf = (req) => ({ id: req.user.id, name: req.user.username || null, ip: req.ip });
const METHOD_WORDS = Object.freeze({ CASH: 'in cash', MOMO: 'by MoMo', BANK: 'by bank transfer' });

// The customer is told, and every open page of theirs and the shop's reloads.
// `invoice_paid` and `invoice_received` are the two events released apps listen
// to: the second means "there is an invoice to pay", which is true again after
// an undo. No amount is ever sent as USDC.
const _announceOutsidePayment = (req, { profile, invoice, undone }) => setImmediate(() => {
  try {
    const total = billText(invoice);
    const how = METHOD_WORDS[invoice.paymentMethod];
    const notificationService = req.app.get('notificationService');
    if (notificationService) {
      Promise.resolve(notificationService.sendNotification({
        userId: invoice.customerId,
        title: undone ? 'Invoice open again' : 'Invoice paid',
        body: undone
          ? `${profile.businessName} marked your invoice ${invoice.invoiceRef} as not paid. ${total} is still to pay.`
          : `${profile.businessName} marked your invoice ${invoice.invoiceRef} as paid: ${total} ${how}.`,
        category: 'GENERAL',
        actionPayload: { action: 'OPEN_INVOICE', invoiceId: invoice.id, route: `/bills/${invoice.id}` },
      })).catch((err) => logger.error({ err }, '[invoice/outside-payment] notification error'));
    }
    const io = req.app.get('socketio');
    if (!io) return;
    const facts = {
      invoiceId: invoice.id, invoiceRef: invoice.invoiceRef, businessName: profile.businessName,
      status: invoice.status, currency: 'GHS', billTotalGhs: Number(invoice.billTotalGhs).toFixed(2),
      recordedByShop: true,
    };
    const rooms = [...new Set([invoice.customerId, profile.userId])].map((id) => `user_${id}`);
    if (undone) {
      for (const room of rooms) io.to(room).emit('invoice_payment_undone', facts);
      io.to(`user_${invoice.customerId}`).emit('invoice_received', facts);
      return;
    }
    const paid = { ...facts, customerPaidGhs: facts.billTotalGhs, paymentMethod: invoice.paymentMethod, paidAt: invoice.paidAt };
    for (const room of rooms) io.to(room).emit('invoice_paid', paid);
  } catch (err) { logger.error({ err }, '[invoice/outside-payment] notification error'); }
});

// POST /api/business/invoices/:invoiceId/mark-paid  { method: CASH|MOMO|BANK, note? }
// The shop records that the customer paid it directly. Azaman moves no money.
exports.markInvoicePaid = async (req, res) => {
  const prisma = req.app.get("prisma");
  try {
    const profile = await _ownedProfile(prisma, req, INVOICE_WORK);
    const { invoice, changed } = await outsidePayment.markPaid(prisma, {
      invoiceId: req.params.invoiceId, businessProfileId: profile.id,
      method: req.body?.method, note: req.body?.note, actor: _actorOf(req),
    });
    if (changed) _announceOutsidePayment(req, { profile, invoice, undone: false });
    return res.json({ success: true, invoice, ...(changed ? {} : { alreadyPaid: true }) });
  } catch (err) { return _refuse(res, err); }
};

// POST /api/business/invoices/:invoiceId/undo-paid  { note? }
exports.undoInvoicePaid = async (req, res) => {
  const prisma = req.app.get("prisma");
  try {
    const profile = await _ownedProfile(prisma, req, INVOICE_WORK);
    const { invoice, changed } = await outsidePayment.undoMarkPaid(prisma, {
      invoiceId: req.params.invoiceId, businessProfileId: profile.id,
      note: req.body?.note, actor: _actorOf(req),
    });
    if (changed) _announceOutsidePayment(req, { profile, invoice, undone: true });
    return res.json({ success: true, invoice, ...(changed ? {} : { alreadyOpen: true }) });
  } catch (err) { return _refuse(res, err); }
};

// POST /api/business/invoices/:invoiceId/pay  (CUSTOMER pays — auth = customer)
exports.payInvoice = async (req, res) => {
  const prisma = req.app.get("prisma");
  const io = req.app.get("socketio");
  const emitBalanceUpdate = req.app.get("emitBalanceUpdate");
  try {
    const { tipUsdc, customerNote, customerCoveredFee } = req.body;
    const { invoice, customerPays, businessReceives, fee, alreadyPaid } = await invoiceSvc.payInvoice(prisma, {
      invoiceId: req.params.invoiceId, customerId: req.user.id,
      tipUsdc, customerNote, customerCoveredFee,
    });
    // ── IDEMPOTENT REPLAY ───────────────────────────────────────────────────
    // payTxHash was already set — no money moved this call. Skip all
    // notifications, socket emits, and balance updates (businessReceives/fee
    // are undefined here anyway) and return the existing paid invoice silently.
    if (alreadyPaid) {
      return res.json({ success: true, invoice, customerPays, alreadyPaid: true });
    }
    const bizOwnerId = invoice.businessProfile?.userId ?? null;
    // In cedis only (services/merchantCediText.js): what the business received
    // is kept in USDC, so its cedi value at the current rate, or no amount.
    // A cedi invoice is said without an amount rather than with a wrong one.
    const receivedText = invoice.currency === 'GHS' ? null : await cediTextFor(prisma, { usdc: businessReceives });
    setImmediate(() => {
      try {
        // Real-time balance update to both parties
        if (emitBalanceUpdate) {
          emitBalanceUpdate(req.user.id);
          if (bizOwnerId) emitBalanceUpdate(bizOwnerId);
        }
        // Notify business of payment
        const notificationService = req.app.get("notificationService");
        if (notificationService && bizOwnerId) {
          notificationService.sendNotification({
            userId: bizOwnerId,
            title: '💰 Invoice Paid',
            body: receivedText
              ? `${invoice.businessProfile.businessName}: Invoice ${invoice.invoiceRef} paid — you received ${receivedText}`
              : `${invoice.businessProfile.businessName}: Invoice ${invoice.invoiceRef} paid`,
            category: 'GENERAL',
            actionPayload: { action: 'OPEN_INVOICE', invoiceId: invoice.id, route: `/business/invoices/${invoice.id}` },
          });
        }
        const invoicePaidPayload = {
          invoiceId: invoice.id, invoiceRef: invoice.invoiceRef,
          customerPaidUsdc: customerPays, businessReceives, fee,
        };
        // The same post-commit convergence event goes to both the payer and
        // the business owner. The business portal and Flutter customer inbox
        // can therefore converge from the same authoritative settlement edge.
        if (io) {
          io.to(`user_${req.user.id}`).emit('invoice_paid', invoicePaidPayload);
          if (bizOwnerId && bizOwnerId !== req.user.id) {
            io.to(`user_${bizOwnerId}`).emit('invoice_paid', invoicePaidPayload);
          }
        }
      } catch (e) { logger.error({ err: e }, '[invoice/pay] notification error'); }
    });
    return res.json({ success: true, invoice, customerPays, businessReceives, fee });
  } catch (err) {
    if (err.message === 'INSUFFICIENT_FUNDS') {
      return res.status(402).json({ success: false, message: 'Insufficient balance to pay this invoice.' });
    }
    return _err(res, err);
  }
};

// GET /api/users/invoices — customer's own incoming invoices
exports.listMyInvoices = async (req, res) => {
  const prisma = req.app.get("prisma");
  try {
    const result = await invoiceSvc.listInvoicesForCustomer(prisma, {
      customerId: req.user.id, status: req.query.status,
      limit: req.query.limit, cursor: req.query.cursor,
    });
    return res.json({ success: true, ...result });
  } catch (err) { return _err(res, err); }
};

// POST /api/business/reviews — customer posts a review
exports.createReview = async (req, res) => {
  const prisma = req.app.get("prisma");
  try {
    const { businessProfileId, locationId, rating, comment, sourceType, orderId, invoiceId } = req.body;
    const review = await reviewSvc.createReview(prisma, {
      businessProfileId, locationId, reviewerId: req.user.id,
      rating, comment, sourceType, orderId, invoiceId,
    }, { notificationService: req.app.get('notificationService') });
    return res.status(201).json({ success: true, review });
  } catch (err) { return _err(res, err); }
};

// GET /api/business/reviews/eligible?businessProfileId= — the signed-in
// customer's own purchases at this business that they can still review.
// Takes the internal id, as POST /api/business/reviews does.
exports.listReviewableSources = async (req, res) => {
  const { businessProfileId } = req.query;
  if (typeof businessProfileId !== 'string' || !businessProfileId.trim()) {
    return res.status(400).json({ success: false, message: 'businessProfileId is required.' });
  }
  try {
    const sources = await reviewSvc.listReviewableSources(req.app.get('prisma'), {
      businessProfileId: businessProfileId.trim(), customerId: req.user.id,
    });
    return res.status(200).json({ success: true, sources });
  } catch (err) {
    logger.error({ err }, '[listReviewableSources]');
    return res.status(500).json({ success: false, message: 'We could not load what you can review. Try again.' });
  }
};

// GET /api/business/:bizId/reviews — public listing
exports.listReviews = async (req, res) => {
  const prisma = req.app.get("prisma");
  try {
    const biz = await prisma.businessProfile.findUnique({ where: { bizId: req.params.bizId } });
    if (!biz || biz.isSuspended) return res.status(404).json({ success: false, message: 'Business not found.' });
    const result = await reviewSvc.listReviews(prisma, {
      businessProfileId: biz.id, limit: req.query.limit, cursor: req.query.cursor,
    });
    return res.json({ success: true, ...result });
  } catch (err) { return _err(res, err); }
};
