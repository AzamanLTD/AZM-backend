'use strict';

const { Prisma } = require('@prisma/client');
const router = require('express').Router();
const { protect } = require('../middleware/authMiddleware');
const { protectActive } = require('../middleware/banGuardMiddleware');
// A customer's own orders never include a till sale: old ones carry the
// cashier's id, and they are not the cashier's purchases.
const { excludingTillOrders } = require('../src/lib/tillOrder');
const { validateConfiguredProduct } = require('../services/storefrontProductConfigurationService');
const { priceConfiguredLine } = require('../services/storefrontCheckoutLines');
const {
  scopedIdempotencyKey,
  checkoutFingerprint,
  orderFingerprint,
  findExistingByScopedKey,
} = require('../utils/storefrontOrderIdentity');
// Sold-out (86'd) dishes and dishes outside their section's serving window
// are refused with a typed code before any order is written.
const { findOrderRefusal, sendOrderRefusal } = require('../services/menuAvailabilityService');
// Promotions: chosen (code or automatic) before the order is written, applied
// atomically once its line prices are final (services/promotionService).
const promotionService = require('../services/promotionService');
// The total the customer saw in the basket is what they are charged.
const basket = require('../services/basketService');
// Holiday closures the owner recorded refuse an online order while every
// branch is closed (services/storeClosureService).
const { findClosureRefusal, sendClosureRefusal } = require('../services/storeClosureService');
const { priceConfiguredGhsLine } = require('../services/storefrontCheckoutLines');
const priceService = require('../services/businessPriceService');
const ghsStoreEscrow = require('../services/ghsStoreEscrowService');
const shopFulfilment = require('../services/shopFulfilmentService');
const orderNotices = require('../services/shopOrderNotices');

// A cedi cart paid under ESCROW gets its cedi escrow once the order's final
// (discounted) amount is known. Returns { order } or { refusal }; a refusal
// withdraws the unpaid order (its stock hold is given back by the release
// trigger) so nothing is left half-made.
async function attachCediEscrow(prisma, order, { customerId, paymentMode, logger }) {
  if (!order || order.currency !== 'GHS' || order.escrowId) return { order };
  if (String(paymentMode || 'DIRECT').toUpperCase() !== 'ESCROW') return { order };
  if (order.status !== 'AWAITING_PAYMENT') return { order };
  try {
    const { escrow, ticketId } = await ghsStoreEscrow.createGhsEscrowForOrder(prisma, { orderId: order.id, customerId });
    order.escrowId = escrow.id;
    order.ticketId = ticketId;
    order.escrow = escrow;
    return { order };
  } catch (err) {
    logger?.warn?.({ err, orderId: order.id }, 'Cedi escrow could not be created; unpaid order withdrawn');
    // Withdrawn whether or not a promotion was applied (the customer has not
    // paid; the promotion's use stays counted, as for any cancelled order).
    // The idempotency key is released so a retry is a fresh checkout.
    await prisma.businessOrder.updateMany({
      where: { id: order.id, status: 'AWAITING_PAYMENT', escrowId: null },
      data: { status: 'CANCELLED', cancelledAt: new Date(), idempotencyKey: null, idempotencyRequestHash: null },
    });
    const status = err?.code === 'NATIVE_GHS_PURCHASE_DISABLED' ? 503 : 409;
    return { refusal: { status, code: err?.code || 'CEDI_ESCROW_FAILED', message: err?.message || 'The cedi payment could not be prepared. Nothing was charged.' } };
  }
}

const ORDER_STATUSES = new Set([
  'AWAITING_PAYMENT', 'PAID', 'DELIVERED', 'COMPLETED', 'DISPUTED', 'REFUNDED', 'CANCELLED',
]);

async function attachVariantSnapshots(prisma, order) {
  if (!order || !Array.isArray(order.items) || order.items.length === 0) return order;
  const rows = await prisma.$queryRaw`
    SELECT id, variants
    FROM "BusinessOrderItem"
    WHERE "orderId" = ${order.id}
  `;
  const byId = new Map(rows.map(row => [row.id, row.variants ?? {}]));
  order.items = order.items.map(item => ({ ...item, variants: byId.get(item.id) ?? {} }));
  return order;
}

async function attachVariantSnapshotsToOrders(prisma, orders) {
  if (!orders.length) return orders;
  const orderIds = orders.map(order => order.id);
  const rows = await prisma.$queryRaw`
    SELECT id, "orderId", variants
    FROM "BusinessOrderItem"
    WHERE "orderId" IN (${Prisma.join(orderIds)})
  `;
  const byOrder = new Map();
  for (const row of rows) {
    if (!byOrder.has(row.orderId)) byOrder.set(row.orderId, new Map());
    byOrder.get(row.orderId).set(row.id, row.variants ?? {});
  }
  for (const order of orders) {
    const byId = byOrder.get(order.id) || new Map();
    order.items = (order.items || []).map(item => ({ ...item, variants: byId.get(item.id) ?? {} }));
  }
  return orders;
}

function decodeCursor(raw) {
  if (!raw) return null;
  try {
    const decoded = JSON.parse(Buffer.from(String(raw), 'base64url').toString('utf8'));
    if (!decoded?.createdAt || !decoded?.id) return null;
    const createdAt = new Date(decoded.createdAt);
    if (Number.isNaN(createdAt.getTime())) return null;
    return { createdAt, id: String(decoded.id) };
  } catch (_) {
    return null;
  }
}

function encodeCursor(order) {
  return Buffer.from(JSON.stringify({ createdAt: order.createdAt.toISOString(), id: order.id })).toString('base64url');
}

function persistenceFailure(res, originalStatus, originalJson, logger, err) {
  logger?.error?.({ err }, 'Storefront checkout configuration persistence failed');
  originalStatus(503);
  return originalJson({
    success: false,
    message: 'Checkout completed but configuration data could not be finalized. Please retry safely.',
    retryable: true,
  });
}

// Pricing a configured cart (base price + chosen options, exact decimals),
// recording the chosen options on each line and holding tracked stock all
// happen in the legacy handler's own transaction (routes/storefrontRoutes.js,
// services/storefrontCheckoutLines.js). This boundary used to re-price the
// committed order afterwards in a second transaction, in JS numbers; an order
// could then be left at the base price if that second step failed. It now
// only refuses an invalid selection early and owns the durable identity.

router.post('/:businessProfileId/checkout', protect, protectActive, async (req, res, next) => {
  try {
    const prisma = req.app.get('prisma');
    const { businessProfileId } = req.params;
    const userId = req.user.id;
    const body = req.body || {};

    if (!Array.isArray(body.items) || body.items.length === 0) {
      return res.status(400).json({ success: false, message: 'items array is required and must not be empty.' });
    }
    if (body.items.length > 50) {
      return res.status(400).json({ success: false, message: 'Maximum 50 items per order.' });
    }

    const productIds = body.items.map(item => item?.productId).filter(Boolean);
    if (productIds.length !== body.items.length) {
      return res.status(400).json({ success: false, message: 'All items must have a productId.' });
    }

    // A replay is answered before the menu checks: a retry of a checkout
    // that already succeeded must get its order back even if a dish has
    // since sold out or its serving window closed.
    const clientKey = body.idempotencyKey == null ? null : String(body.idempotencyKey).trim();
    const idempotencyKey = clientKey ? scopedIdempotencyKey(businessProfileId, userId, clientKey) : null;
    const privatePrice = body.cartOfferId != null;
    if (privatePrice && (
      typeof body.cartOfferId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(body.cartOfferId)
      || !idempotencyKey || typeof body.idempotencyKey !== 'string'
      || String(body.currency || '').trim().toUpperCase() !== 'GHS'
      || String(body.paymentMode ?? 'DIRECT').toUpperCase() !== 'DIRECT'
      || String(body.promotionCode ?? '').trim()
      || !['number', 'string'].includes(typeof body.expectedTotalGhs)
    )) {
      return res.status(400).json({ success: false, code: 'INVALID_CART_OFFER', message: 'Choose direct payment in cedis without a promotion code to use this store price.' });
    }
    const requestHash = checkoutFingerprint(body);

    if (idempotencyKey) {
      const existing = await findExistingByScopedKey(prisma, businessProfileId, userId, idempotencyKey);
      if (existing) {
        if ((privatePrice || existing.idempotencyRequestHash) && existing.idempotencyRequestHash !== requestHash) {
          return res.status(409).json({ success: false, message: 'This checkout idempotency key was already used for different cart contents.' });
        }
        try {
          const order = await prisma.businessOrder.findUnique({ where: { id: existing.id }, omit: { shopCourier: true }, include: { items: true, escrow: true } });
          const promoted = privatePrice ? { order } : await promotionService.completeReplayedPromotion(prisma, {
            order, code: body.promotionCode, customerId: userId, paymentMode: body.paymentMode, logger: req.app.get('logger'),
          });
          if (promoted.refusal) {
            return res.status(promoted.refusal.status).json({ success: false, code: promoted.refusal.code, message: promoted.refusal.message });
          }
          // A replay of a cedi cart whose escrow step did not finish.
          const paid = await attachCediEscrow(prisma, promoted.order || order, {
            customerId: userId, paymentMode: body.paymentMode, logger: req.app.get('logger'),
          });
          if (paid.refusal) {
            return res.status(paid.refusal.status).json({ success: false, code: paid.refusal.code, message: paid.refusal.message });
          }
          await attachVariantSnapshots(prisma, order);
          return res.status(200).json({ success: true, data: { order, idempotent: true } });
        } catch (err) {
          return persistenceFailure(res, res.status.bind(res), res.json.bind(res), req.app.get('logger'), err);
        }
      }
    }

    if (sendOrderRefusal(res, await findOrderRefusal(prisma, { businessProfileId, productIds }))) return undefined;
    if (sendClosureRefusal(res, await findClosureRefusal(prisma, { businessProfileId }))) return undefined;

    const cedi = body.currency != null && String(body.currency).trim().toUpperCase() === 'GHS';
    const products = await prisma.businessProduct.findMany({
      where: { id: { in: productIds }, businessProfileId, isActive: true, isAvailable: true },
      select: { id: true, name: true, priceUsdc: true, variants: true, modifierGroups: true },
    });
    const productMap = new Map(products.map(product => [product.id, product]));
    // A product priced only in cedis has no USDC price (priceUsdc NULL). This
    // checkout charges USDC, so it refuses such an item with a typed code
    // rather than charging 0, its options alone, or a converted figure. The
    // select above always returns the column, so a missing price is NULL.
    // A cedi cart (currency 'GHS') is priced in cedis instead; the handler
    // (routes/storefrontRoutes.js) refuses any line with no cedi figure.
    const ghsPrices = cedi
      ? await priceService.resolveEffectiveGhsPrices(prisma, products.map(product => product.id))
      : null;
    const noUsdc = cedi ? [] : products.filter(product => product.priceUsdc === null);
    if (noUsdc.length > 0) {
      return res.status(422).json({
        success: false,
        code: 'USDC_PRICE_UNAVAILABLE',
        message: 'Some items are priced in cedis only and cannot be paid in USDC here.',
        productIds: noUsdc.map(product => product.id),
      });
    }

    const preparedItems = [];
    for (const item of body.items) {
      const product = productMap.get(item.productId);
      if (!product) {
        return res.status(404).json({ success: false, message: `Product ${item.productId} not available.` });
      }

      const quantity = Number(item.quantity);
      if (!Number.isInteger(quantity) || quantity < 1 || quantity > 1000) {
        return res.status(400).json({ success: false, message: `Invalid quantity for product ${item.productId}.` });
      }

      const validation = validateConfiguredProduct(product, item.variants);
      if (validation.error) return res.status(400).json({ success: false, code: 'INVALID_PRODUCT_OPTIONS', message: validation.error });

      // Priced exactly as the order's own lines will be (base price plus the
      // chosen options, Decimal), so the promotion chosen here is judged on
      // the figures the customer is charged.
      if (cedi) {
        const base = ghsPrices.get(product.id);
        // No cedi price: left to the handler, which names every such product.
        if (!base) continue;
        const ghsLine = priceConfiguredGhsLine(product, item.variants, quantity, base.amountExact);
        if (ghsLine.error) continue;
        preparedItems.push({ productId: product.id, quantity, unitPrice: ghsLine.unitPriceGhs });
        continue;
      }
      const line = priceConfiguredLine(product, item.variants, quantity);
      if (line.error) return res.status(400).json({ success: false, code: line.code, message: line.error });
      preparedItems.push({ productId: product.id, quantity, unitPrice: line.unitPrice });
    }

    // expectedTotalGhs: a price or an offer that changed since the basket was
    // shown is said, not charged. Judged only when every line has a cedi price;
    // the handler names those that have none.
    let agreedTotal = null;
    try {
      if (cedi) agreedTotal = basket.agreedTotalOf(body.expectedTotalGhs);
    } catch (err) {
      if (!(err instanceof basket.BasketError)) throw err;
      return res.status(err.status).json({ success: false, code: err.code, message: err.message });
    }

    const promotionCodeSent = body.promotionCode != null && String(body.promotionCode).trim() !== '';
    let promotionChoice = null;
    try {
      // A private price is compared to current automatic discounts inside
      // the order transaction. It can never combine with another promotion.
      if (!privatePrice) promotionChoice = await promotionService.selectPromotion(prisma, {
        businessProfileId, customerId: userId, code: body.promotionCode, items: preparedItems,
        currency: cedi ? 'GHS' : 'USDC',
      });
    } catch (err) {
      if (!(err instanceof promotionService.PromotionError)) throw err;
      return res.status(err.status).json({ success: false, code: err.code, message: err.message });
    }
    if (!privatePrice && agreedTotal && preparedItems.length === body.items.length) {
      const total = promotionChoice
        ? promotionChoice.total
        : preparedItems.reduce((sum, item) => sum.plus(item.unitPrice.times(item.quantity)), new Prisma.Decimal(0));
      if (!agreedTotal.eq(total)) return res.status(409).json(basket.totalChanged(total));
    }

    req.body = { ...body, ...(idempotencyKey ? { idempotencyKey } : {}) };

    let statusCode = 200;
    const originalStatus = res.status.bind(res);
    const originalJson = res.json.bind(res);
    res.status = code => {
      statusCode = code;
      return originalStatus(code);
    };
    res.json = async payload => {
      try {
        if (statusCode === 400 && idempotencyKey && typeof payload?.message === 'string' && payload.message.includes('idempotencyKey')) {
          const existing = await findExistingByScopedKey(prisma, businessProfileId, userId, idempotencyKey);
          if (existing) {
            if ((privatePrice || existing.idempotencyRequestHash) && existing.idempotencyRequestHash !== requestHash) {
              originalStatus(409);
              return originalJson({ success: false, message: 'This checkout idempotency key was already used for different cart contents.' });
            }
            try {
              const order = await prisma.businessOrder.findUnique({ where: { id: existing.id }, omit: { shopCourier: true }, include: { items: true, escrow: true } });
              const promoted = privatePrice ? { order } : await promotionService.completeReplayedPromotion(prisma, {
                order, code: body.promotionCode, customerId: userId, paymentMode: body.paymentMode, logger: req.app.get('logger'),
              });
              if (promoted.refusal) {
                originalStatus(promoted.refusal.status);
                return originalJson({ success: false, code: promoted.refusal.code, message: promoted.refusal.message });
              }
              const paid = await attachCediEscrow(prisma, promoted.order || order, {
                customerId: userId, paymentMode: body.paymentMode, logger: req.app.get('logger'),
              });
              if (paid.refusal) {
                originalStatus(paid.refusal.status);
                return originalJson({ success: false, code: paid.refusal.code, message: paid.refusal.message });
              }
              await attachVariantSnapshots(prisma, order);
              originalStatus(200);
              return originalJson({ success: true, data: { order, idempotent: true } });
            } catch (err) {
              return persistenceFailure(res, originalStatus, originalJson, req.app.get('logger'), err);
            }
          }
        }

        const order = payload?.data?.order;
        if (payload?.success && order?.id) {
          if (privatePrice && payload.data.idempotent) {
            // The inner handler can lose the insert to a concurrent retry.
            // It returns only the identity of the winner. Return its actual
            // lines and agreed price without applying another promotion.
            const winner = await prisma.businessOrder.findFirst({
              where: { id: order.id, businessProfileId, customerId: userId, idempotencyKey, idempotencyRequestHash: requestHash },
              omit: { shopCourier: true }, include: { items: true, escrow: true },
            });
            if (!winner) {
              originalStatus(409);
              return originalJson({ success: false, code: 'CART_OFFER_CHANGED', message: 'Review the cart again.' });
            }
            await attachVariantSnapshots(prisma, winner);
            return originalJson({ success: true, data: { order: winner, idempotent: true } });
          }
          // A private checkout committed the hash with its receipt.
          if (idempotencyKey && !privatePrice) {
            await prisma.$executeRaw`
              UPDATE "BusinessOrder"
              SET "idempotencyRequestHash" = ${requestHash}
              WHERE id = ${order.id}
                AND "businessProfileId" = ${businessProfileId}
                AND "customerId" = ${userId}
            `;
          }

          // The discount is worked out on the lines the order was committed
          // with: the server's own price for each product and chosen options
          // (services/storefrontCheckoutLines.js), the same figures the
          // customer is charged. The cart's priced lines are only the
          // fallback if the order came back without its lines.
          const committedLines = promotionService.orderPromotionLines(order);
          const promoted = privatePrice ? { order } : await promotionService.applyCheckoutPromotion(prisma, {
            order,
            choice: promotionChoice,
            codeSent: promotionCodeSent,
            customerId: userId,
            items: committedLines.length > 0 ? committedLines : preparedItems,
            paymentMode: body.paymentMode,
            logger: req.app.get('logger'),
          });
          if (promoted.refusal) {
            originalStatus(promoted.refusal.status);
            return originalJson({ success: false, code: promoted.refusal.code, message: promoted.refusal.message });
          }
          if (promoted.order) payload.data.order = promoted.order;
          // A promotion may have reloaded the full row, including staff routing.
          delete payload.data.order.shopCourier;
          // An offer that ended between the check above and now: the unpaid
          // order is withdrawn and the customer sees the new total first. An
          // order this request only found again was agreed when it was made.
          const written = payload.data.order;
          if (agreedTotal && !payload.data.idempotent && written.currency === 'GHS' && !agreedTotal.eq(new Prisma.Decimal(String(written.amountGhs)))) {
            await promotionService.withdrawUnpaidOrder(prisma, written, { withPromotion: written.promotionId ?? null });
            originalStatus(409);
            return originalJson(basket.totalChanged(written.amountGhs));
          }
          const paid = await attachCediEscrow(prisma, payload.data.order, {
            customerId: userId, paymentMode: body.paymentMode, logger: req.app.get('logger'),
          });
          if (paid.refusal) {
            originalStatus(paid.refusal.status);
            return originalJson({ success: false, code: paid.refusal.code, message: paid.refusal.message });
          }
          // The staff hear of it now the amount is final (after the promotion).
          // A request that lost the race to its own twin gets that twin's order,
          // which was already announced.
          if (!payload.data.idempotent) {
            const placed = payload.data.order;
            shopFulfilment.announceNewOrder(placed);
            setImmediate(() => orderNotices.newOrder(req.app, placed));
          }
        }
      } catch (err) {
        return persistenceFailure(res, originalStatus, originalJson, req.app.get('logger'), err);
      }
      return originalJson(payload);
    };

    return next();
  } catch (err) {
    return next(err);
  }
});

// POST /api/storefront/:businessProfileId/order — single-item storefront
// order under the SAME durable identity boundary as /checkout
// (docs/retail-checkout-integrity.md): the client key is scoped to
// (business, customer, key) and every replay/convergence path compares the
// exact request fingerprint — identical requests replay the same logical
// order; ANY materially different reuse of a key fails closed with 409.
// On a miss the request falls through to the legacy handler with the key
// already scoped, and the response wrapper persists the request fingerprint
// on the created order.
router.post('/:businessProfileId/order', protect, protectActive, async (req, res, next) => {
  try {
    const prisma = req.app.get('prisma');
    const { businessProfileId } = req.params;
    const userId = req.user.id;
    const body = req.body || {};

    if (body.cartOfferId != null) {
      return res.status(400).json({ success: false, code: 'INVALID_CART_OFFER', message: 'Use the basket checkout for a store price.' });
    }

    if (!body.productId) {
      return res.status(400).json({ success: false, message: 'productId is required.' });
    }

    const clientKey = body.idempotencyKey == null ? null : String(body.idempotencyKey).trim();
    const idempotencyKey = clientKey ? scopedIdempotencyKey(businessProfileId, userId, clientKey) : null;
    const requestHash = orderFingerprint(body);

    if (idempotencyKey) {
      const existing = await findExistingByScopedKey(prisma, businessProfileId, userId, idempotencyKey);
      if (existing) {
        if (existing.idempotencyRequestHash && existing.idempotencyRequestHash !== requestHash) {
          return res.status(409).json({ success: false, message: 'This order idempotency key was already used for a different request.' });
        }
        const order = await prisma.businessOrder.findUnique({
          where: { id: existing.id },
          select: { id: true, orderRef: true, status: true },
        });
        return res.status(200).json({ success: true, data: { order, idempotent: true } });
      }
    }

    if (sendOrderRefusal(res, await findOrderRefusal(prisma, { businessProfileId, productIds: [body.productId] }))) return undefined;
    if (sendClosureRefusal(res, await findClosureRefusal(prisma, { businessProfileId }))) return undefined;

    req.body = { ...body, ...(idempotencyKey ? { idempotencyKey } : {}) };

    let statusCode = 200;
    const originalStatus = res.status.bind(res);
    const originalJson = res.json.bind(res);
    res.status = code => {
      statusCode = code;
      return originalStatus(code);
    };
    res.json = async payload => {
      try {
        if (statusCode === 400 && idempotencyKey && typeof payload?.message === 'string' && payload.message.includes('idempotencyKey')) {
          const existing = await findExistingByScopedKey(prisma, businessProfileId, userId, idempotencyKey);
          if (existing) {
            if (existing.idempotencyRequestHash && existing.idempotencyRequestHash !== requestHash) {
              originalStatus(409);
              return originalJson({ success: false, message: 'This order idempotency key was already used for a different request.' });
            }
            const order = await prisma.businessOrder.findUnique({
              where: { id: existing.id },
              select: { id: true, orderRef: true, status: true },
            });
            originalStatus(200);
            return originalJson({ success: true, data: { order, idempotent: true } });
          }
        }

        const order = payload?.data?.order;
        if (payload?.success && order?.id && idempotencyKey) {
          await prisma.$executeRaw`
            UPDATE "BusinessOrder"
            SET "idempotencyRequestHash" = ${requestHash}
            WHERE id = ${order.id}
              AND "businessProfileId" = ${businessProfileId}
              AND "customerId" = ${userId}
          `;
        }
      } catch (err) {
        req.app.get('logger')?.error?.({ err }, 'Storefront order idempotency persistence failed');
      }
      return originalJson(payload);
    };

    return next();
  } catch (err) {
    return next(err);
  }
});

router.get('/me/orders', protect, protectActive, async (req, res, next) => {
  try {
    const prisma = req.app.get('prisma');
    const take = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 50);
    const cursorRaw = req.query.cursor ? String(req.query.cursor) : null;
    const cursor = decodeCursor(cursorRaw);
    if (cursorRaw && !cursor) return res.status(400).json({ success: false, message: 'Invalid order history cursor.' });
    const status = req.query.status ? String(req.query.status).trim().toUpperCase() : null;
    if (status && !ORDER_STATUSES.has(status)) return res.status(400).json({ success: false, message: 'Invalid order status filter.' });

    const where = {
      customerId: req.user.id,
      ...excludingTillOrders(),
      ...(status ? { status } : {}),
      ...(cursor ? { OR: [{ createdAt: { lt: cursor.createdAt } }, { createdAt: cursor.createdAt, id: { lt: cursor.id } }] } : {}),
    };
    const rows = await prisma.businessOrder.findMany({
      where,
      omit: { shopCourier: true },
      include: { items: true, escrow: true, businessProfile: { select: { id: true, businessName: true, isTesting: true, category: true, logoUrl: true } } },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: take + 1,
    });
    const hasMore = rows.length > take;
    const orders = hasMore ? rows.slice(0, take) : rows;
    await attachVariantSnapshotsToOrders(prisma, orders);
    return res.json({ success: true, data: { orders, hasMore, nextCursor: hasMore ? encodeCursor(orders[orders.length - 1]) : null } });
  } catch (err) {
    return next(err);
  }
});

router.get('/me/orders/:orderId', protect, protectActive, async (req, res, next) => {
  try {
    const prisma = req.app.get('prisma');
    const order = await prisma.businessOrder.findFirst({
      where: { id: req.params.orderId, customerId: req.user.id, ...excludingTillOrders() },
      omit: { shopCourier: true },
      include: { items: true, escrow: true, ticket: true, businessProfile: { select: { id: true, businessName: true, isTesting: true, category: true, logoUrl: true } } },
    });
    if (!order) return res.status(404).json({ success: false, message: 'Order not found.' });
    await attachVariantSnapshots(prisma, order);
    return res.json({ success: true, data: { order } });
  } catch (err) {
    return next(err);
  }
});

router.get('/:businessProfileId/orders', protect, protectActive, async (req, res, next) => {
  try {
    const prisma = req.app.get('prisma');
    const { businessProfileId } = req.params;
    const take = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 50);
    const skip = Math.max(parseInt(req.query.offset, 10) || 0, 0);
    const where = { businessProfileId, customerId: req.user.id, ...excludingTillOrders() };
    const [orders, total] = await Promise.all([
      prisma.businessOrder.findMany({ where, omit: { shopCourier: true }, include: { items: true, escrow: true }, orderBy: { createdAt: 'desc' }, take, skip }),
      prisma.businessOrder.count({ where }),
    ]);
    await attachVariantSnapshotsToOrders(prisma, orders);
    return res.json({ success: true, data: { orders, total, hasMore: skip + orders.length < total } });
  } catch (err) {
    return next(err);
  }
});

router.get('/:businessProfileId/orders/:orderId', protect, protectActive, async (req, res, next) => {
  try {
    const prisma = req.app.get('prisma');
    const order = await prisma.businessOrder.findFirst({ where: { id: req.params.orderId, businessProfileId: req.params.businessProfileId, customerId: req.user.id, ...excludingTillOrders() }, omit: { shopCourier: true }, include: { items: true, escrow: true, ticket: true } });
    if (!order) return res.status(404).json({ success: false, message: 'Order not found.' });
    await attachVariantSnapshots(prisma, order);
    return res.json({ success: true, data: { order } });
  } catch (err) {
    return next(err);
  }
});

module.exports = router;
