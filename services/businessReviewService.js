// services/businessReviewService.js
// =============================================================================
// AZAMAN — BUSINESS REVIEW SERVICE (Discovery Sprint, 2026-06-20)
//
// Reviews are written inside a $transaction that ALSO recomputes
// BusinessProfile.averageRating via aggregate(), so the denormalized rating can
// never drift from the actual review set. One review per order / per invoice is
// enforced by the @unique columns (orderId / invoiceId) on BusinessReview.
// =============================================================================
'use strict';

const { isTillOrder, excludingTillOrders } = require('../src/lib/tillOrder');

// What can be reviewed. createReview enforces these and listReviewableSources
// offers by them, so the customer is never offered a purchase that is refused.
const REVIEWABLE_ORDER_STATUS = 'COMPLETED';
const REVIEWABLE_INVOICE_STATUS = 'PAID';
const REVIEWABLE_SOURCES_PER_KIND = 20;

// Praise from inside is not a review: neither the owner nor anyone who works
// there may review a business, whatever they bought. TERMINATED staff are
// customers again.
const worksAt = async (prisma, { businessProfileId, userId }) => {
  const [owned, job] = await Promise.all([
    prisma.businessProfile.findFirst({ where: { id: businessProfileId, userId }, select: { id: true } }),
    prisma.businessEmployee.findFirst({ where: { businessProfileId, userId, status: { not: 'TERMINATED' } }, select: { id: true } }),
  ]);
  return Boolean(owned || job);
};

// ── createReview ───────────────────────────────────────────────────────────
const createReview = async (prisma, {
  businessProfileId, locationId, reviewerId, rating, comment, sourceType, orderId, invoiceId
}, { notificationService = null } = {}) => {
  if (orderId != null && invoiceId != null) {
    throw new Error('Choose one order or one invoice for a review.');
  }
  const r = parseInt(rating, 10);
  if (isNaN(r) || r < 1 || r > 5) throw new Error('Rating must be an integer between 1 and 5.');
  const cleanComment = comment ? String(comment).slice(0, 1000) : null;

  if (sourceType === 'ORDER') {
    if (!orderId) throw new Error("orderId required for ORDER review.");
    const order = await prisma.businessOrder.findUnique({ where: { id: orderId } });
    if (!order) throw new Error('Order not found.');
    if (order.businessProfileId !== businessProfileId) throw new Error('Order does not belong to this business.');
    if (order.status !== REVIEWABLE_ORDER_STATUS) throw new Error('Can only review completed orders.');
    // A till sale is never the reviewer's purchase. A new one belongs to no one
    // (customerId NULL); an old one was recorded against the cashier who rang
    // it up, and would let staff post a "verified purchase" review of their
    // own business. Both are refused, whoever asks.
    if (isTillOrder(order)) throw new Error('A till sale cannot be reviewed.');
    if (order.customerId == null) throw new Error('This sale has no customer, so it cannot be reviewed.');
    if (order.customerId !== reviewerId) throw new Error('Only the customer can review this order.');
  } else if (sourceType === 'INVOICE') {
    if (!invoiceId) throw new Error("invoiceId required for INVOICE review.");
    const invoice = await prisma.businessInvoice.findUnique({ where: { id: invoiceId } });
    if (!invoice) throw new Error('Invoice not found.');
    if (invoice.businessProfileId !== businessProfileId) throw new Error('Invoice does not belong to this business.');
    if (invoice.status !== REVIEWABLE_INVOICE_STATUS) throw new Error('Can only review paid invoices.');
    if (invoice.customerId !== reviewerId) throw new Error('Only the customer can review this invoice.');
  } else {
    throw new Error('Invalid sourceType. Must be ORDER or INVOICE.');
  }

  if (await worksAt(prisma, { businessProfileId, userId: reviewerId })) {
    throw new Error('You cannot review a business you own or work at.');
  }

  const transactionResult = await prisma.$transaction(async (tx) => {
    let review;
    try {
      review = await tx.businessReview.create({ data: {
        businessProfileId,
        locationId: locationId || null,
        reviewerId,
        rating: r,
        comment: cleanComment,
        sourceType,
        orderId: orderId || null,
        invoiceId: invoiceId || null,
      }});
    } catch (err) {
      if (err.code === 'P2002') {
        throw new Error('You have already reviewed this order/invoice.');
      }
      throw err;
    }
    await refreshRating(tx, businessProfileId);
    // MARKETPLACE v2: After a positive review, auto-follow the business
    // (if the customer hasn't already) — this seeds the story feed.
    if (r >= 4) {
        try {
            await tx.businessFollower.upsert({
                where: {
                    businessProfileId_customerId: { businessProfileId, customerId: reviewerId }
                },
                update: {},
                create: { businessProfileId, customerId: reviewerId }
            });
            // No counter to bump: BusinessProfile has no followerCount column.
            // The count is read from BusinessFollower rows.
        } catch (e) {
            // Non-blocking — don't fail the review if the follow fails
        }
    }

    return review;
  });

  // Record trust score outcome after successful review
  try {
      const logger = require('../src/config/logger');
      const { recordBookingOutcome } = require('./marketplace/trustScoreService');
      await recordBookingOutcome(prisma, { customerId: reviewerId, outcome: 'COMPLETED' });
  } catch (e) {
      // Non-blocking
  }

  // Notify the business of the new review
  try {
      const business = await prisma.businessProfile.findUnique({
          where: { id: businessProfileId },
          select: { userId: true, businessName: true }
      });
      if (business) {
          // The Notification model has no `type`/`metadata` columns and
          // `MARKETPLACE` is not a NotificationCategory value — the previous
          // create could never validate, and the silent catch meant the
          // business NEVER received a review notification. The event type
          // rides inside actionPayload (the model's Json column) and the
          // category uses a real enum value (transit-reminder precedent #270).
          const record = await prisma.notification.create({
              data: {
                  userId: business.userId,
                  category: 'STOREFRONT',
                  title: 'New review',
                  body: `${r}★ review from a customer.`,
                  actionPayload: {
                      action: 'REVIEW_RECEIVED',
                      type: 'REVIEW_RECEIVED',
                      reviewId: transactionResult.id,
                      businessProfileId: businessProfileId,
                      rating: r,
                  },
              }
          });
          await notificationService?.announce(record);
      }
  } catch (e) {}

  return transactionResult;
};

// The shop's rating and count, from the reviews people can see. Runs in the
// transaction of the change that made it stale.
async function refreshRating(tx, businessProfileId) {
  const agg = await tx.businessReview.aggregate({
    where: { businessProfileId, hiddenAt: null },
    _avg: { rating: true },
    _count: true,
  });
  await tx.businessProfile.update({
    where: { id: businessProfileId },
    data: { averageRating: agg._avg.rating || 0, reviewCount: agg._count },
  });
}

// ── listReviews ────────────────────────────────────────────────────────────
const listReviews = async (prisma, { businessProfileId, limit, cursor }) => {
  const take = Math.min(parseInt(limit, 10) || 20, 50);
  const reviews = await prisma.businessReview.findMany({
    where: { businessProfileId, hiddenAt: null },
    take: take + 1,
    orderBy: { createdAt: 'desc' },
    include: {
      reviewer: { select: { id: true, username: true, displayName: true, profilePictureUrl: true } },
      location: { select: { label: true } },
    },
    ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
  });
  const hasMore = reviews.length > take;
  return { reviews: reviews.slice(0, take), hasMore, nextCursor: hasMore ? reviews[take-1].id : null };
};

// ── listReviewableSources ──────────────────────────────────────────────────
// The signed-in customer's own purchases at one business that createReview
// would accept: completed orders that are not till sales, and paid invoices,
// with no review yet. The newest of each kind, orders first.
//
// "No review yet" means no review at all, whichever business it names: orderId
// and invoiceId are unique on BusinessReview, so any existing row refuses a
// second one.
const listReviewableSources = async (prisma, { businessProfileId, customerId }) => {
  // Prisma drops an undefined filter, which would list other customers' rows.
  if (typeof businessProfileId !== 'string' || !businessProfileId) throw new Error('businessProfileId is required.');
  if (!Number.isInteger(customerId)) throw new Error('customerId is required.');

  if (await worksAt(prisma, { businessProfileId, userId: customerId })) return [];

  const mine = { businessProfileId, customerId, review: { is: null } };
  const newest = { orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: REVIEWABLE_SOURCES_PER_KIND };
  const [orders, invoices] = await Promise.all([
    prisma.businessOrder.findMany({
      where: { ...mine, status: REVIEWABLE_ORDER_STATUS, ...excludingTillOrders() },
      select: { id: true, orderRef: true },
      ...newest,
    }),
    prisma.businessInvoice.findMany({
      where: { ...mine, status: REVIEWABLE_INVOICE_STATUS },
      select: { id: true, invoiceRef: true },
      ...newest,
    }),
  ]);
  return [
    ...orders.map((o) => ({ sourceType: 'ORDER', id: o.id, reference: o.orderRef })),
    ...invoices.map((i) => ({ sourceType: 'INVOICE', id: i.id, reference: i.invoiceRef })),
  ];
};

module.exports = { createReview, refreshRating, listReviews, listReviewableSources };
