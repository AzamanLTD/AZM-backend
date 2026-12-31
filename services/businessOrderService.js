// services/businessOrderService.js
const { emitWebhookEvent } = require('./webhookEmitter');
const { sumOrdersByCurrency, averageOrderValue } = require('../src/lib/businessRevenueAggregate');
const { newBillNumber } = require('./billNumber');
const { Prisma } = require('@prisma/client');
const { OrderCurrencyError, CODES: CURRENCY_CODES, readOrderAmount } = require('../src/lib/businessOrderCurrency');
const { excludingTillOrders, isTillOrder } = require('../src/lib/tillOrder');
const { testingTag } = require('./testingBusiness');
// Native-GHS pricing authority: a cedi order is priced from the merchant's own
// confirmed price row, never from a client number and never from a conversion.
const { resolveEffectiveGhsPrice, BusinessPriceError } = require('./businessPriceService');
const { findOrderRefusalLocked } = require('./menuAvailabilityService');

const logger = require('../src/config/logger');

// After the store marks an order handed over, the buyer has this long to
// confirm ("Got it") or report a problem before the store is paid anyway.
// Fixed at delivery time (deliveredAt is written once, by markDelivered).
const ORDER_RELEASE_AFTER_DELIVERY_MS = 72 * 60 * 60 * 1000;
const _RELEASABLE_ESCROW = ['FUNDED', 'IN_PROGRESS', 'PENDING_SETTLEMENT'];

// The money fields of an order.delivered / order.completed webhook, in the
// order's OWN currency. Reporting only: nothing here moves money.
//  - USDC (and legacy untagged) orders keep the historical payload exactly
//    (`amount` is Number(amountUsdc)) and only gain `currency: 'USDC'`.
//  - GHS orders report `amount` from amountGhs, plus the exact 2dp string as
//    `amountGhs` (the same field order.created sends): a cedi order never
//    reports the 0 its empty USDC column used to produce.
//  - An order whose money cannot be read reports `amount: null`, never 0.
const _webhookMoney = (order) => {
    try {
        const { currency, amount } = readOrderAmount(order);
        if (currency === 'GHS') return { currency: 'GHS', amount: Number(amount), amountGhs: amount };
        return { currency: 'USDC', amount: Number(order.amountUsdc) };
    } catch (err) {
        logger.warn({ err: err && err.message, orderId: order && order.id }, '[businessOrder.webhook] order amount unreadable; reporting no amount');
        return { currency: (order && order.currency) || null, amount: null };
    }
};

const _generateOrderRef = (prisma) => newBillNumber(
    (ref) => prisma.businessOrder.findUnique({ where: { orderRef: ref } }),
);

const ORDER_INCLUDE = {
    customer: { select: { id: true, username: true, displayName: true, profilePictureUrl: true, azamanId: true } },
    product: { select: { id: true, name: true, slug: true, imageUrls: true } },
    // A cedi escrow (currency 'GHS') holds its money and Azaman's fee in
    // amountGhs / feeGhs, with the USDC pair NULL. Without them the portal
    // could not show the fee on a cedi sale. They are NULL on a USDC escrow.
    escrow: { select: { id: true, status: true, currency: true, amountUsdc: true, feeUsdc: true, amountGhs: true, feeGhs: true, fundedAt: true, settledAt: true, payerSatisfied: true, payeeSatisfied: true } },
    ticket: { select: { id: true, name: true, status: true } },
    // The order's lines (cart checkout writes one BusinessOrderItem per
    // product). Order reads left them out, so a multi-item order showed no
    // items. A legacy single-product order has none and keeps `product`.
    // A line's money is in the order's currency: unitPrice / lineTotal (USDC)
    // on a USDC or legacy order, unitPriceGhs / lineTotalGhs on a cedi order
    // (prisma/sql/2026-11-28-business-order-item-currency-contract.sql). Only
    // the USDC pair was read, so a cedi order's lines showed no price at all.
    items: {
        select: { id: true, productId: true, name: true, unitPrice: true, quantity: true, notes: true, lineTotal: true, unitPriceGhs: true, lineTotalGhs: true },
        orderBy: { createdAt: 'asc' },
    },
};

const _ESCROW_TO_ORDER = {
    FUNDED: 'PAID', SETTLED: 'COMPLETED', RELEASED: 'COMPLETED',
    DISPUTED: 'DISPUTED', REFUNDED: 'REFUNDED', EXPIRED: 'REFUNDED'
};

const _ESCROW_ALLOWED_ORDER_STATES = {
    FUNDED: ['AWAITING_PAYMENT'],
    SETTLED: ['PAID', 'DELIVERED', 'DISPUTED'],
    RELEASED: ['PAID', 'DELIVERED', 'DISPUTED'],
    DISPUTED: ['AWAITING_PAYMENT', 'PAID', 'DELIVERED'],
    REFUNDED: ['AWAITING_PAYMENT', 'PAID', 'DELIVERED', 'DISPUTED'],
    EXPIRED: ['AWAITING_PAYMENT', 'PAID', 'DELIVERED', 'DISPUTED']
};

const _parseDate = (value, fieldName) => {
    if (value == null || value === '') return null;
    const parsed = new Date(value);
    if (Number.isNaN(parsed.getTime())) throw new Error(`${fieldName} must be a valid date.`);
    return parsed;
};

const _cursorBoundary = async (prisma, cursor, scopeWhere) => {
    if (!cursor) return null;
    const row = await prisma.businessOrder.findFirst({
        where: { id: String(cursor), ...scopeWhere },
        select: { id: true, createdAt: true },
    });
    if (!row) throw new Error('cursor must reference an existing order in the requested scope.');
    return row;
};

const _getRevenueByDay = async (prisma, businessProfileId) => {
    const to = new Date();
    const from = new Date(to);
    from.setUTCHours(0, 0, 0, 0);
    from.setUTCDate(from.getUTCDate() - 29);

    // PARTITIONED BY CURRENCY, NEVER MERGED (local-fiat-first).
    //
    // This series used to be COALESCE(SUM("amountUsdc"), 0) per day. A native-GHS
    // order carries NO USDC amount at all (the CHECK enforces the pairing), so a
    // merchant who takes only cedis saw a chart of zeros while their money was
    // real. A total that omits the customer's money is not a display nuance, it
    // is a wrong number. Merging the two would be wrong the other way: it would
    // present cedis as dollars.
    //
    // Rules this shape encodes:
    //  - GHS comes from "amountGhs" (exact pesewas), never from a valuation.
    //  - USDC comes from "amountUsdc". Rows written before the currency contract
    //    carry a USDC amount and a NULL currency; they count as USDC, which is
    //    what they are, and are never re-labelled as cedis.
    //  - A currency with no activity that day is null, not 0: a merchant with no
    //    USDC takings simply has no USDC reading. That is the normal state.
    //  - Sums come back ::text so no value passes through a JS float.
    //  - a corrupt row (both amounts, or neither for a tagged order, or an
    //    unknown currency) does NOT get counted into a total and does NOT get
    //    skipped. The per-order reader refuses such a row outright, and this
    //    series refuses with it: two different answers to "what is this row
    //    worth" is how a chart quietly disagrees with a total.
    //  - a sale counts on the day it COMPLETED (completedAt, written with the
    //    COMPLETED status), not the day it was placed: an order placed on the
    //    1st and completed on the 5th is the 5th's revenue. A completed row
    //    with no completedAt (written before it was recorded) counts on the
    //    day it was placed, the only date it has.
    const rows = await prisma.$queryRaw`
        SELECT DATE_TRUNC('day', COALESCE("completedAt", "createdAt")) AS date,
               COALESCE(SUM(CASE WHEN "currency" = 'GHS' THEN "amountGhs" ELSE 0 END), 0)::text AS ghs,
               COUNT(*) FILTER (WHERE "currency" = 'GHS') AS ghs_count,
               COALESCE(SUM(CASE WHEN ("currency" IS NULL OR "currency" = 'USDC') THEN "amountUsdc" ELSE 0 END), 0)::text AS usdc,
               COUNT(*) FILTER (WHERE "currency" IS NULL OR "currency" = 'USDC') AS usdc_count,
               COUNT(*) FILTER (
                   WHERE ("currency" = 'GHS'  AND ("amountGhs" IS NULL OR "amountUsdc" IS NOT NULL))
                      OR ("currency" = 'USDC' AND "amountUsdc" IS NULL)
                      OR ("currency" IS NOT NULL AND "currency" NOT IN ('GHS', 'USDC'))
               ) AS corrupt
        FROM "BusinessOrder"
        WHERE "businessProfileId" = ${businessProfileId}
          AND status = 'COMPLETED'
          AND COALESCE("completedAt", "createdAt") >= ${from}
        GROUP BY 1
        ORDER BY 1 ASC
    `;

    const byDate = new Map();
    for (const row of rows) {
        byDate.set(new Date(row.date).toISOString().slice(0, 10), row);
    }

    const corruptDays = rows.filter((row) => Number(row.corrupt) > 0);
    if (corruptDays.length > 0) {
        // Same refusal as sumOrdersByCurrency / readOrderAmount. A row that
        // cannot be read must never be guessed at, silently counted, or quietly
        // left out of the money the merchant sees.
        throw new OrderCurrencyError(
            CURRENCY_CODES.CORRUPT,
            `Revenue series contains ${corruptDays.length} day(s) with unreadable order amounts.`,
            { days: corruptDays.map((r) => new Date(r.date).toISOString().slice(0, 10)) }
        );
    }

    const result = [];
    for (let cursor = new Date(from); cursor <= to; cursor.setUTCDate(cursor.getUTCDate() + 1)) {
        const key = cursor.toISOString().slice(0, 10);
        const label = new Intl.DateTimeFormat('en', {
            month: 'short',
            day: 'numeric',
            timeZone: 'UTC',
        }).format(cursor);

        const row = byDate.get(key);
        const ghsCount = row ? Number(row.ghs_count) : 0;
        const usdcCount = row ? Number(row.usdc_count) : 0;
        // A caller-supplied row is read defensively: the legacy series contract
        // was {date, revenue}, and a double that still returns exactly that must
        // not crash the endpoint. Missing partitions simply mean no reading.
        const ghs = row ? new Prisma.Decimal(row.ghs ?? '0') : null;
        const usdc = row ? new Prisma.Decimal(row.usdc ?? '0') : null;

        result.push({
            date: key,
            label,
            // Legacy USDC scalar, unchanged meaning, kept for existing clients.
            revenue: row && row.revenue !== undefined
                ? Number(row.revenue)
                : (usdc ? Number(usdc) : 0),
            byCurrency: {
                GHS: ghsCount > 0 ? ghs.toFixed(2) : null,
                USDC: usdcCount > 0 ? usdc.toFixed(8) : null,
            },
        });
    }
    return result;
};

const createOrder = async (prisma, { businessProfileId, customerId, productId, escrowId, ticketId, amountUsdc, title, description, customerNotes }) => {
    if (!businessProfileId) throw new Error('businessProfileId is required.');
    if (!customerId) throw new Error('customerId is required.');
    const amount = Number(amountUsdc);
    if (!Number.isFinite(amount) || amount <= 0) throw new Error('amountUsdc must be a positive finite number.');
    const cleanTitle = String(title || '').trim();
    if (cleanTitle.length < 1 || cleanTitle.length > 200) throw new Error('title must be 1–200 chars.');

    const business = await prisma.businessProfile.findUnique({ where: { id: businessProfileId }, select: { id: true, userId: true } });
    if (!business) throw new Error('Business profile not found.');

    if (productId) {
        const product = await prisma.businessProduct.findUnique({ where: { id: productId }, select: { id: true, businessProfileId: true, isActive: true } });
        if (!product || product.businessProfileId !== businessProfileId) throw new Error('Product not found.');
        if (!product.isActive) throw new Error('Product is not available.');
    }

    if (escrowId) {
        const escrow = await prisma.smartEscrow.findUnique({ where: { id: escrowId }, select: { id: true, payerId: true, payeeId: true, amountUsdc: true } });
        if (!escrow) throw new Error('Escrow not found.');
        if (escrow.payerId !== customerId) throw new Error('Escrow payer does not match the customer.');
        if (escrow.payeeId !== business.userId) throw new Error('Escrow payee does not match the business owner.');
        if (Number(escrow.amountUsdc) !== amount) throw new Error('Escrow amount does not match the order amount.');
    }

    const orderRef = await _generateOrderRef(prisma);
    const createIn = (db) => db.businessOrder.create({
        data: { businessProfileId, customerId, productId: productId || null, escrowId: escrowId || null, ticketId: ticketId || null, status: 'AWAITING_PAYMENT', orderRef, title: cleanTitle, description: description ? String(description).slice(0, 500) : null, amountUsdc: amount, customerNotes: customerNotes ? String(customerNotes).slice(0, 500) : null }
    });
    // A dish or product that is sold out, out of stock or not being served now
    // is refused with an OrderAvailabilityError, judged on a locked row in the
    // transaction that writes the order.
    const order = productId
        ? await prisma.$transaction(async (tx) => {
            const refusal = await findOrderRefusalLocked(tx, {
                businessProfileId, productIds: [productId], lock: 'SHARE', refuseOutOfStock: true,
            });
            if (refusal) throw refusal;
            return createIn(tx);
        })
        : await createIn(prisma);
    emitWebhookEvent(businessProfileId, 'order.created', { orderId: order.id, orderRef: order.orderRef, customerId, amount: order.amountUsdc, status: order.status });
    return order;
};

// ── Native-GHS order creation ────────────────────────────────────────────────
// A Ghanaian merchant prices in cedis (BusinessPrice.amountExact, 2dp, currency
// GHS, confirmed). This is the writer that turns that price into an order: the
// total is computed server-side from the merchant's own confirmed price, never
// from a client-supplied number, and the order carries NO USDC amount at all.
//
// There is deliberately NO USDC fallback. If a product has no confirmed GHS
// price, the call is refused rather than quietly priced in another currency: a
// merchant who has only ever quoted cedis must never discover that a sale was
// recorded against a USDC column. Creating a GHS order requires no conversion
// rate, no USDC balance and no external price feed.
const createGhsOrder = async (prisma, {
    businessProfileId, customerId, productId, quantity, title, description, customerNotes,
}) => {
    if (!businessProfileId) throw new Error('businessProfileId is required.');
    if (!customerId) throw new Error('customerId is required.');
    if (!productId) throw new Error('productId is required for a GHS order (the price comes from the product).');
    const cleanTitle = String(title || '').trim();
    if (cleanTitle.length < 1 || cleanTitle.length > 200) throw new Error('title must be 1–200 chars.');

    const qty = quantity === undefined || quantity === null ? 1 : Number(quantity);
    if (!Number.isInteger(qty) || qty < 1 || qty > 999) throw new Error('quantity must be an integer between 1 and 999.');

    const business = await prisma.businessProfile.findUnique({ where: { id: businessProfileId }, select: { id: true, userId: true } });
    if (!business) throw new Error('Business profile not found.');

    const product = await prisma.businessProduct.findUnique({ where: { id: productId }, select: { id: true, businessProfileId: true, isActive: true, isAvailable: true } });
    if (!product || product.businessProfileId !== businessProfileId) throw new Error('Product not found.');
    if (!product.isActive) throw new Error('Product is not available.');
    if (product.isAvailable === false) throw new Error('Product is not available.');

    // The merchant's confirmed cedi price is the ONLY authority for the amount.
    const price = await resolveEffectiveGhsPrice(prisma, productId);
    if (!price) {
        throw new BusinessPriceError('GHS_PRICE_UNAVAILABLE',
            `product ${productId} has no confirmed current GHS price — refusing to create an order rather than pricing it in another currency`);
    }

    // Exact: 2dp cedi price times an integer count stays a Decimal end to end.
    const unitGhs = new Prisma.Decimal(price.amountExact);
    if (!unitGhs.gt(0)) throw new BusinessPriceError('GHS_PRICE_NOT_POSITIVE', `product ${productId} has a non-positive GHS price`);

    const orderRef = await _generateOrderRef(prisma);
    const order = await prisma.businessOrder.create({
        data: {
            businessProfileId,
            customerId,
            productId,
            status: 'AWAITING_PAYMENT',
            orderRef,
            title: cleanTitle,
            description: description ? String(description).slice(0, 500) : null,
            customerNotes: customerNotes ? String(customerNotes).slice(0, 500) : null,
            currency: 'GHS',
            amountGhs: unitGhs.times(qty),
            amountUsdc: null,
        },
    });
    emitWebhookEvent(businessProfileId, 'order.created', {
        orderId: order.id, orderRef: order.orderRef, customerId, currency: 'GHS', amountGhs: String(order.amountGhs), status: order.status,
    });
    return order;
};

const getOrder = async (prisma, { orderId }) => prisma.businessOrder.findUnique({ where: { id: orderId }, omit: { shopCourier: true }, include: ORDER_INCLUDE });

const listOrdersForBusiness = async (prisma, { businessProfileId, status, limit, cursor, customerId, productId, dateFrom, dateTo }) => {
    const take = Math.min(Math.max(parseInt(limit, 10) || 20, 1), 50);
    const from = _parseDate(dateFrom, 'dateFrom');
    const to = _parseDate(dateTo, 'dateTo');
    if (from && to && from > to) throw new Error('dateFrom must be earlier than or equal to dateTo.');
    const where = { businessProfileId };
    if (status) where.status = status;
    if (customerId) where.customerId = parseInt(customerId, 10);
    if (productId) where.productId = productId;
    if (from || to) { where.createdAt = {}; if (from) where.createdAt.gte = from; if (to) where.createdAt.lte = to; }
    const boundary = await _cursorBoundary(prisma, cursor, where);
    const pageWhere = { ...where };
    if (boundary) pageWhere.AND = [{ OR: [{ createdAt: { lt: boundary.createdAt } }, { createdAt: boundary.createdAt, id: { lt: boundary.id } }] }];
    const [total, rows] = await Promise.all([
        prisma.businessOrder.count({ where }),
        prisma.businessOrder.findMany({ where: pageWhere, take: take + 1, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], include: ORDER_INCLUDE })
    ]);
    const hasMore = rows.length > take;
    const page = hasMore ? rows.slice(0, take) : rows;
    // A till sale has no customer of its own; whoever had it on their phone is named.
    const atTill = await require('./till/receipts').customersOf(prisma, page);
    // Staff need the size of the physical return to ask for a fresh scan.
    // Never copy the private identifiers or other ledger metadata to an order.
    const tillIds = page.filter(isTillOrder).map(order => order.id);
    const counts = new Map();
    if (tillIds.length && prisma.businessLedgerEntry?.findMany) {
        const sales = await prisma.businessLedgerEntry.findMany({
            where: { businessProfileId, sourceType: 'POS_SALE', sourceId: { in: tillIds }, reversalOfId: null },
            select: { sourceId: true, metadata: true },
        });
        for (const sale of sales) {
            const count = sale.metadata?.serialUnitCount;
            if (Number.isSafeInteger(count) && count > 0) counts.set(sale.sourceId, count);
        }
    }
    const orders = page.map(order => ({
        ...order,
        ...(atTill.get(order.id) ? { tillCustomer: atTill.get(order.id) } : {}),
        ...(counts.has(order.id) ? { serialUnitCount: counts.get(order.id) } : {}),
    }));
    return { orders, hasMore, nextCursor: hasMore ? orders[orders.length - 1].id : null, total };
};

const listOrdersForCustomer = async (prisma, { customerId, status, limit, cursor }) => {
    // A customer's history is the orders that carry THEIR id. A walk-in till
    // sale carries none (customerId NULL), so it is in no one's history. A
    // missing id must never become "no filter", which would list every order.
    if (!Number.isInteger(customerId) || customerId < 1) throw new Error('customerId is required.');
    const take = Math.min(Math.max(parseInt(limit, 10) || 20, 1), 50);
    // Old till sales carry the CASHIER's id: they are not the cashier's purchases.
    const scope = { customerId, ...excludingTillOrders() };
    if (status) scope.status = status;
    const boundary = await _cursorBoundary(prisma, cursor, scope);
    const where = { ...scope };
    if (boundary) where.AND = [{ OR: [{ createdAt: { lt: boundary.createdAt } }, { createdAt: boundary.createdAt, id: { lt: boundary.id } }] }];
    const rows = await prisma.businessOrder.findMany({ where, take: take + 1, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], omit: { shopCourier: true }, include: { ...ORDER_INCLUDE, businessProfile: { select: { isTesting: true } } } });
    const hasMore = rows.length > take;
    // An order at one of Azaman's testing businesses says so (testingTag).
    const orders = (hasMore ? rows.slice(0, take) : rows)
        .map(({ businessProfile, ...order }) => ({ ...order, ...testingTag(businessProfile) }));
    return { orders, hasMore, nextCursor: hasMore ? orders[orders.length - 1].id : null };
};

const _handOverError = (code, message) => Object.assign(new Error(message), { code });

// extraData: more columns written in the same claim (the shop handover step,
// services/shopFulfilmentService), so the hand-over is one write.
const markDelivered = async (prisma, { orderId, businessProfileId, deliveryNotes, extraData, pickupClaim, legacyOnly = false }) => {
    const pre = await prisma.businessOrder.findUnique({ where: { id: orderId }, select: { escrowId: true } });
    const data = {
        ...(extraData || {}),
        status: 'DELIVERED', deliveredAt: new Date(),
        // Nothing said at the hand-over leaves the customer's own words standing.
        ...(deliveryNotes ? { deliveryNotes: String(deliveryNotes).slice(0, 500) } : {}),
    };
    // A suspended store cannot hand orders over (the claim fails for it).
    const claimWhere = { id: orderId, businessProfileId, status: 'PAID', businessProfile: { is: { isSuspended: false } } };
    // The shop service supplies the reviewed order fields after checking the code.
    if (pickupClaim) claimWhere.AND = pickupClaim;
    // Enforce this on the same write that moves a paid order. The dedicated
    // handover supplies the reviewed code version, courier and stage instead.
    if (legacyOnly) claimWhere.fulfilment = null;
    let updated;
    if (pre && pre.escrowId) {
        // An escrow-backed order is handed over only while its payment is
        // held: the escrow row is locked first, so the hand-over and a
        // refund or dispute cannot interleave, and an unpaid order (DRAFT)
        // never starts the buyer's release window.
        updated = await prisma.$transaction(async (tx) => {
            await tx.$executeRaw`SELECT id FROM "SmartEscrow" WHERE "id" = ${pre.escrowId} FOR UPDATE`;
            const escrow = await tx.smartEscrow.findUnique({ where: { id: pre.escrowId }, select: { status: true } });
            if (!escrow || !_RELEASABLE_ESCROW.includes(escrow.status)) {
                throw _handOverError('ORDER_NOT_PAID', 'This order is not paid (or its payment is no longer held), so it cannot be marked handed over.');
            }
            return tx.businessOrder.updateMany({ where: { ...claimWhere, escrowId: pre.escrowId }, data });
        });
    } else {
        updated = await prisma.businessOrder.updateMany({ where: claimWhere, data });
    }
    if (updated.count === 0) {
        const order = await prisma.businessOrder.findUnique({ where: { id: orderId }, select: { businessProfileId: true, status: true, fulfilment: true } });
        if (!order) throw new Error('Order not found.');
        if (order.businessProfileId !== businessProfileId) throw new Error('You do not own this order.');
        if (order.status !== 'PAID') {
            throw new Error(`Order must be in PAID status to mark as delivered. Current status: ${order.status}.`);
        }
        if (legacyOnly && order.fulfilment != null) {
            throw _handOverError('ORDER_HANDOVER_REQUIRED', 'Use the store handover to confirm the customer code.');
        }
        if (pickupClaim) throw _handOverError('ORDER_CHANGED', 'This order just changed. Refresh and try again.');
        throw _handOverError('STORE_SUSPENDED', 'This store is suspended and cannot hand orders over.');
    }
    const order = await prisma.businessOrder.findUnique({ where: { id: orderId }, include: ORDER_INCLUDE });
    // Handing the order over is the store's side of the escrow: it marks the
    // store satisfied, so the buyer's "Got it" releases the payment. Best
    // effort: if it fails, the escrow stays FUNDED and the release sweep
    // still pays the store 72h after hand-over (it releases FUNDED too, and
    // the 30-day expiry refund skips handed-over orders).
    if (order && order.escrowId) {
        try {
            const escrow = await prisma.smartEscrow.findUnique({
                where: { id: order.escrowId },
                select: { payeeId: true, status: true, payeeSatisfied: true },
            });
            if (escrow && !escrow.payeeSatisfied && _RELEASABLE_ESCROW.includes(escrow.status)) {
                const escrowService = require('./escrowService');
                await escrowService.markSatisfied(prisma, { escrowId: order.escrowId, userId: escrow.payeeId });
            }
        } catch (err) {
            logger.warn({ err: err && err.message, orderId }, '[businessOrder.markDelivered] store-side satisfaction not recorded');
        }
    }
    if (order) {
        emitWebhookEvent(businessProfileId, 'order.delivered', {
            orderId: order.id,
            orderRef: order.orderRef,
            ..._webhookMoney(order),
            status: order.status,
        });
    }
    return order;
};

const _rewards = () => require('./storeRewards/orderHooks');

const updateOrderStatusFromEscrow = async (prisma, escrowId, escrowStatus) => {
    if (!_ESCROW_TO_ORDER[escrowStatus]) return null;
    const order = await prisma.businessOrder.findFirst({
        where: { escrowId },
        select: { id: true, status: true, businessProfileId: true, orderRef: true, amountUsdc: true, amountGhs: true, currency: true }
    });
    if (!order) return null;
    if (!_ESCROW_ALLOWED_ORDER_STATES[escrowStatus]?.includes(order.status)) return order;
    const mapped = _ESCROW_TO_ORDER[escrowStatus];
    const data = { status: mapped };
    if (mapped === 'COMPLETED') data.completedAt = new Date();
    const transitioned = await prisma.businessOrder.updateMany({ where: { id: order.id, status: order.status }, data });
    if (transitioned.count === 0) return prisma.businessOrder.findUnique({ where: { id: order.id }, select: { id: true, status: true, completedAt: true, cancelledAt: true } });
    const updated = await prisma.businessOrder.findUnique({ where: { id: order.id }, select: { id: true, status: true, completedAt: true, cancelledAt: true, orderRef: true, amountUsdc: true, amountGhs: true, currency: true } });
    // Store rewards: a paid order may earn the customer a voucher; a refunded
    // one takes back what only it earned. Fail-soft and idempotent: it can
    // neither fail nor repeat the order's own transition.
    if (mapped === 'PAID' || mapped === 'COMPLETED') await _rewards().afterOrderPaid(prisma, order.id);
    else if (mapped === 'REFUNDED') await _rewards().afterOrderReversed(prisma, order.id);
    if (mapped === 'COMPLETED' && updated?.status === 'COMPLETED') {
        await require('./ownerActivity').activity(prisma, 'businessOrder', order.id);
        emitWebhookEvent(order.businessProfileId, 'order.completed', {
            orderId: updated.id,
            orderRef: updated.orderRef || order.orderRef,
            // The money is read from the row this function selected itself
            // (the post-update read carries the same columns as a fallback).
            ..._webhookMoney(updated && (updated.amountUsdc != null || updated.amountGhs != null) ? updated : order),
            status: updated.status,
        });
    }
    return updated;
};

// =============================================================================
// RELEASE AFTER DELIVERY — an escrow-paid order the store handed over, with
// no "Got it" and no reported problem within ORDER_RELEASE_AFTER_DELIVERY_MS,
// is paid to the store. One transaction per order: the escrow row is locked
// first, the order and escrow are re-read, the escrow is released through the
// canonical primitive and the order completes in the same commit. A disputed,
// refunded or settled escrow is not claimable, so a report always wins.
// =============================================================================
const _releaseDeliveredOrder = async (prisma, { orderId, now }) => {
    const escrowService = require('./escrowService');
    const pre = await prisma.businessOrder.findUnique({ where: { id: orderId }, select: { escrowId: true } });
    if (!pre || !pre.escrowId) return { released: false, reason: 'NO_ESCROW' };
    const escrowId = pre.escrowId;
    const out = await prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT id FROM "SmartEscrow" WHERE "id" = ${escrowId} FOR UPDATE`;
        const order = await tx.businessOrder.findUnique({
            where: { id: orderId },
            select: { id: true, status: true, deliveredAt: true, escrowId: true, businessProfileId: true, orderRef: true, amountUsdc: true, amountGhs: true, currency: true },
        });
        if (!order || order.status !== 'DELIVERED' || order.escrowId !== escrowId) {
            return { released: false, reason: 'NOT_DELIVERED' };
        }
        const escrow = await tx.smartEscrow.findUnique({ where: { id: escrowId } });
        if (!escrow || !_RELEASABLE_ESCROW.includes(escrow.status)) {
            return { released: false, reason: `ESCROW_${escrow ? escrow.status : 'MISSING'}` };
        }
        // The buyer's window runs from the later of hand-over and payment:
        // a hand-over recorded before the money was held cannot shorten it.
        const startedAt = Math.max(
            order.deliveredAt ? new Date(order.deliveredAt).getTime() : Infinity,
            escrow.fundedAt ? new Date(escrow.fundedAt).getTime() : 0,
        );
        if (!Number.isFinite(startedAt) || now < startedAt + ORDER_RELEASE_AFTER_DELIVERY_MS) {
            return { released: false, reason: 'HELD' };
        }
        // Never paid out automatically to a suspended store or a banned payee:
        // held for review.
        const store = await tx.businessProfile.findUnique({ where: { id: order.businessProfileId }, select: { isSuspended: true } });
        const payee = await tx.user.findUnique({ where: { id: escrow.payeeId }, select: { banStatus: true } });
        if ((store && store.isSuspended) || (payee && payee.banStatus && payee.banStatus !== 'ACTIVE')) {
            return { released: false, reason: 'PAYEE_HELD' };
        }
        const settled = await escrowService._releaseEscrowTx(tx, escrow, 'SETTLED');
        const done = await tx.businessOrder.updateMany({
            where: { id: orderId, status: 'DELIVERED' },
            data: { status: 'COMPLETED', completedAt: new Date(now) },
        });
        if (done.count !== 1) throw new Error('ORDER_STATE_CHANGED: the order moved while its payment was released.');
        return { released: true, escrow: settled, order };
    });
    if (out.released) {
        await require('./ownerActivity').activity(prisma, 'businessOrder', orderId);
        try {
            if (typeof escrowService._afterReleaseCommitted === 'function') {
                escrowService._afterReleaseCommitted(prisma, out.escrow, escrowId, 'SETTLED');
            }
            // The order completed inside the release (so the post-commit sync
            // finds nothing to move): say so to the store's integrations here.
            emitWebhookEvent(out.order.businessProfileId, 'order.completed', {
                orderId: out.order.id,
                orderRef: out.order.orderRef,
                ..._webhookMoney(out.order),
                status: 'COMPLETED',
            });
        } catch (err) {
            logger.warn({ err: err && err.message, orderId }, '[businessOrder.release] post-commit fan-out failed');
        }
    }
    return out;
};

const releaseDeliveredOrders = async (prisma, { now = Date.now(), limit = 100, maxPages = 10 } = {}) => {
    const out = { checked: 0, released: 0, held: 0, failed: 0, releasedOrders: [] };
    const seen = new Set();
    for (let page = 0; page < maxPages; page += 1) {
        // Rows already handled this run are excluded by id (a released row
        // leaves the filter, so a cursor on it would skip the next one).
        const due = await prisma.businessOrder.findMany({
            where: {
                status: 'DELIVERED',
                escrowId: { not: null },
                deliveredAt: { lte: new Date(now - ORDER_RELEASE_AFTER_DELIVERY_MS) },
                escrow: { is: { status: { in: _RELEASABLE_ESCROW } } },
                ...(seen.size > 0 ? { id: { notIn: [...seen] } } : {}),
            },
            select: { id: true },
            orderBy: [{ deliveredAt: 'asc' }, { id: 'asc' }],
            take: limit,
        });
        const fresh = due.filter((o) => !seen.has(o.id));
        for (const o of fresh) {
            seen.add(o.id);
            out.checked += 1;
            try {
                const r = await _releaseDeliveredOrder(prisma, { orderId: o.id, now });
                if (r.released) {
                    out.released += 1;
                    out.releasedOrders.push(o.id);
                } else {
                    out.held += 1;
                }
            } catch (err) {
                out.failed += 1;
                logger.error({ err: err && err.message, orderId: o.id }, '[businessOrder.release] release after delivery failed');
            }
        }
        if (due.length < limit || fresh.length === 0) break;
    }
    return out;
};

const getBusinessStats = async (prisma, { businessProfileId }) => {
    const [totalOrders, completedOrders, pendingOrders, disputedOrders, cancelledOrders, revenueAgg, revenueRows, recentOrders, revenueByDay, invoiceSent, invoicePaid, invoiceRevenue] = await Promise.all([
        prisma.businessOrder.count({ where: { businessProfileId } }),
        prisma.businessOrder.count({ where: { businessProfileId, status: 'COMPLETED' } }),
        prisma.businessOrder.count({ where: { businessProfileId, status: { in: ['AWAITING_PAYMENT', 'PAID', 'DELIVERED'] } } }),
        prisma.businessOrder.count({ where: { businessProfileId, status: 'DISPUTED' } }),
        prisma.businessOrder.count({ where: { businessProfileId, status: { in: ['REFUNDED', 'CANCELLED'] } } }),
        // Legacy USDC scalar. SQL SUM ignores NULLs, so this counts only orders
        // that actually carry a USDC amount — which is what it has always meant.
        prisma.businessOrder.aggregate({ where: { businessProfileId, status: 'COMPLETED' }, _sum: { amountUsdc: true } }),
        // Currency-partitioned totals, added alongside it (never merged).
        // See src/lib/businessRevenueAggregate.js.
        prisma.businessOrder.findMany({
            where: { businessProfileId, status: 'COMPLETED' },
            select: { currency: true, amountUsdc: true, amountGhs: true },
        }),
        prisma.businessOrder.findMany({ where: { businessProfileId }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 5, include: ORDER_INCLUDE }),
        _getRevenueByDay(prisma, businessProfileId),
        prisma.businessInvoice.count({ where: { businessProfileId, status: 'SENT' } }),
        prisma.businessInvoice.count({ where: { businessProfileId, status: 'PAID' } }),
        prisma.businessInvoice.aggregate({ where: { businessProfileId, status: 'PAID' }, _sum: { billTotalUsdc: true } }),
    ]);
    const revenue = sumOrdersByCurrency(revenueRows);

    // The single figure a dashboard can show without lying. Native GHS wins
    // whenever the merchant has taken cedis, because GHS is the primary rail and
    // for many merchants the only one. USDC appears only when it is the sole
    // activity. This is a CHOICE BETWEEN the two, never a sum of them, and it is
    // null when there is no revenue at all rather than 0.00 of some assumed
    // currency.
    const headline = revenue.counts.GHS > 0
        ? { currency: 'GHS', amount: revenue.GHS }
        : (revenue.counts.USDC > 0 ? { currency: 'USDC', amount: revenue.USDC } : null);
    // `totalRevenue` is kept for existing clients and means USDC revenue ONLY
    // (the SUM above ignores NULL USDC amounts, so GHS orders never enter it).
    // It must never become a merged GHS+USDC figure.
    const totalRevenue = Number(revenueAgg._sum.amountUsdc || 0);
    return {
        totalOrders,
        completedOrders,
        pendingOrders,
        disputedOrders,
        cancelledOrders,
        totalRevenue,
        revenue,
        headline,
        revenueBasis: 'PER_CURRENCY',
        avgOrderValueByCurrency: averageOrderValue(revenue),
        // Legacy USDC scalar: USDC revenue over the completed USDC orders.
        // It divided by every completed order, cedi ones included, so a
        // merchant taking cedis saw their USDC average shrink. With no USDC
        // order there is no USDC average: null, not 0.
        avgOrderValue: revenue.counts.USDC > 0 ? totalRevenue / revenue.counts.USDC : null,
        recentOrders,
        revenueByDay,
        revenueByDayBasis: 'PER_CURRENCY',
        invoiceStats: {
            sent: invoiceSent,
            paid: invoicePaid,
            paidRevenue: Number(invoiceRevenue._sum.billTotalUsdc || 0),
        },
    };
};

module.exports = {
    createOrder, createGhsOrder, getOrder, listOrdersForBusiness, listOrdersForCustomer, markDelivered,
    updateOrderStatusFromEscrow, getBusinessStats,
    releaseDeliveredOrders, ORDER_RELEASE_AFTER_DELIVERY_MS,
};