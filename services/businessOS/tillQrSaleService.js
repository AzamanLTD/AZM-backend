'use strict';
// =============================================================================
// AZAMAN PAY BY QR AT THE TILL (2026-12-08)
//
// The cashier rings up a sale and the till shows a QR
// (`azaman-till:v1:<token>`). The customer scans it with the Azaman app and
// pays from their cedi wallet. The till polls the sale and turns to "Paid".
//
// What is true of every QR sale:
//   • It is priced exactly as a cash sale is (posOrderService: the merchant's
//     confirmed cedi prices, the business's default taxes), when it is rung up.
//     The customer pays that amount; nothing is repriced at payment.
//   • Until it is paid it is only a TillQrSale row. No BusinessOrder exists, so
//     an unpaid sale is in no report and no customer history. It expires after
//     ten minutes. Stock is not taken until payment.
//   • The token is 256 random bits. It is the only way to reach the sale from
//     the customer's side, and it is never logged.
//   • Paying is ONE transaction. The caller's second factor (the action-bound
//     step-up grant, when enforced) is spent first; then the sale is claimed
//     WAITING -> PAID with a compare-and-set (two payers: one wins, the other
//     changes nothing); stock is taken; the order is written; and the money
//     goes through the existing cedi store escrow (services/ghsStoreEscrowService
//     and escrowService.createGhsEscrow / ghsEscrowPostings.fundGhsEscrowTx):
//     a cedi escrow is created and funded from the customer's cedi wallet.
//     The customer is standing at the counter with the goods, so the order is
//     written as handed over (DELIVERED) and the store's side of the escrow is
//     marked satisfied, exactly as markDelivered does. The normal release
//     rules then apply: the customer's "Got it", or the timed release after
//     hand-over. Refunds and disputes work as for any store order.
//   • The business's books get the same INCOME/SALES cedi row a cash sale
//     gets (sourceType POS_SALE), in the same transaction, so the sale is in
//     the sales reports. The escrow fee is the customer's, as on every cedi
//     store order; the store's income is the sale total.
// =============================================================================

const crypto = require('crypto');
const { Prisma } = require('@prisma/client');
const logger = require('../../src/config/logger');
const saleTax = require('./saleTax');
const tillSettings = require('./tillSettings');
const { TILL_ORDER_REF_PREFIX } = require('../../src/lib/tillOrder');
const {
    PosOrderService, PosOrderError, PosOptionPriceUnavailableError, PosInsufficientStockError,
    POS_SETTLEMENT_CONTRACT, tillSchemaReady,
} = require('./posOrderService');

const QR_TEXT_PREFIX = 'azaman-till:v1:';
const SALE_TTL_MS = 10 * 60 * 1000;
const GHS_DP = 2;
const STATUS = Object.freeze({ WAITING: 'WAITING', PAID: 'PAID', EXPIRED: 'EXPIRED', CANCELLED: 'CANCELLED' });
const PAYMENT_METHOD = 'AZAMAN_QR';

const IDEMPOTENCY_KEY_PATTERN = /^[\x21-\x7E]{1,128}$/;
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{20,64}$/;

const refusal = (message, code, status, details = null) => new PosOrderError(message, code, status, details);
const validation = (message) => refusal(message, 'POS_VALIDATION_ERROR', 400);

const ghs = (value) => new Prisma.Decimal(String(value)).toFixed(GHS_DP);

const newToken = () => crypto.randomBytes(32).toString('base64url');
const newOrderRef = () => `${TILL_ORDER_REF_PREFIX}${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;

/** WAITING past its expiry reads as EXPIRED, whether or not the row says so yet. */
const statusOf = (sale, now = new Date()) => (sale.status === STATUS.WAITING && new Date(sale.expiresAt) <= now
    ? STATUS.EXPIRED
    : sale.status);

const linesOf = (sale) => (Array.isArray(sale.lines) ? sale.lines : []).map((l) => ({
    productId: l.productId,
    name: l.name,
    quantity: l.quantity,
    unitPriceGhs: l.unitPriceGhs,
    lineTotalGhs: l.lineTotalGhs,
}));

const displayName = (user) => (user ? (user.displayName && String(user.displayName).trim()) || user.username || null : null);

function normalizeItems(items) {
    if (!Array.isArray(items) || items.length === 0) throw validation('Items are required.');
    if (items.length > 100) throw validation('A till sale can have at most 100 lines.');
    if (items.some((item) => !item || typeof item !== 'object')) throw validation('Each item requires a valid productId and integer quantity from 1 to 50.');
    const optioned = items.filter((item) => ['variant', 'variants', 'selection', 'modifiers', 'modifierGroups', 'options', 'addOns']
        .some((f) => item[f] != null && item[f] !== false && item[f] !== '' && !(Array.isArray(item[f]) && item[f].length === 0)
            && !(typeof item[f] === 'object' && !Array.isArray(item[f]) && Object.keys(item[f]).length === 0)));
    if (optioned.length > 0) throw new PosOptionPriceUnavailableError([...new Set(optioned.map((item) => String(item.productId)))]);
    const normalized = items.map((item) => ({ productId: item.productId, quantity: Number(item.qty ?? item.quantity ?? 1) }));
    for (const item of normalized) {
        if (!item.productId || typeof item.productId !== 'string' || !Number.isInteger(item.quantity) || item.quantity < 1 || item.quantity > 50) {
            throw validation('Each item requires a valid productId and integer quantity from 1 to 50.');
        }
    }
    return normalized;
}

const sameRequest = (sale, normalizedItems, locationId) => {
    const key = (rows) => JSON.stringify([...rows]
        .map((r) => ({ productId: String(r.productId), quantity: Number(r.quantity) }))
        .sort((a, b) => a.productId.localeCompare(b.productId) || a.quantity - b.quantity));
    return key(linesOf(sale)) === key(normalizedItems) && (sale.locationId || null) === (locationId || null);
};

class TillQrSaleService {
    constructor(prisma) {
        this.prisma = prisma;
        this.pos = new PosOrderService(prisma);
    }

    /** The sale as the till sees it. `qrText` only while it can still be paid. */
    async tillView(sale, now = new Date()) {
        const status = statusOf(sale, now);
        let customerName = null;
        if (sale.paidById && typeof this.prisma.user?.findUnique === 'function') {
            const payer = await this.prisma.user.findUnique({ where: { id: sale.paidById }, select: { displayName: true, username: true } });
            customerName = displayName(payer);
        }
        return {
            id: sale.id,
            orderRef: sale.orderRef,
            status,
            currency: 'GHS',
            amountGhs: ghs(sale.amountGhs),
            subtotalGhs: ghs(sale.subtotalGhs),
            taxGhs: ghs(sale.taxGhs),
            taxLines: sale.taxLines || [],
            lines: linesOf(sale),
            expiresAt: sale.expiresAt,
            qrText: status === STATUS.WAITING ? `${QR_TEXT_PREFIX}${sale.token}` : null,
            paidAt: sale.paidAt || null,
            customerName,
            orderId: sale.orderId || null,
            cancelledAt: sale.cancelledAt || null,
            createdAt: sale.createdAt,
        };
    }

    /** Write EXPIRED onto a WAITING row whose time is up (a no-op otherwise). */
    async _settleExpiry(sale, now = new Date()) {
        if (sale.status !== STATUS.WAITING || new Date(sale.expiresAt) > now) return sale;
        await this.prisma.tillQrSale.updateMany({
            where: { id: sale.id, status: STATUS.WAITING, expiresAt: { lte: now } },
            data: { status: STATUS.EXPIRED },
        });
        return this.prisma.tillQrSale.findUnique({ where: { id: sale.id } });
    }

    async _qrRefusal(businessProfileId) {
        const ready = await tillSchemaReady(this.prisma);
        const till = await tillSettings.resolveTill(this.prisma, businessProfileId, { platformCashOpen: false, platformReady: ready });
        if (till.why.qr === null) return null;
        return refusal(
            till.why.qr === tillSettings.WHY.OFF_BUSINESS
                ? 'Azaman pay by QR is turned off in this till\'s settings. Nothing was recorded.'
                : 'Azaman pay by QR at the till is not switched on by Azaman yet. Nothing was recorded.',
            'POS_QR_OFF', 409, { why: till.why.qr });
    }

    /** POST /pos/qr-sale. Returns { sale, duplicate }. */
    async createSale({ businessProfileId, actorId, items, idempotencyKey, locationId = null }) {
        if (!businessProfileId) throw validation('Business context required.');
        if (!actorId) throw validation('Authentication required.');
        if (typeof idempotencyKey !== 'string' || !IDEMPOTENCY_KEY_PATTERN.test(idempotencyKey)) {
            throw validation('idempotencyKey is required: a string of 1 to 128 visible characters, with no spaces. Nothing was recorded.');
        }
        if (locationId != null && typeof locationId !== 'string') throw validation('Invalid locationId.');
        const normalizedItems = normalizeItems(items);

        // A replay of a sale already started under this key gets that sale back.
        const existing = await this.prisma.tillQrSale.findUnique({
            where: { businessProfileId_idempotencyKey: { businessProfileId, idempotencyKey } },
        });
        if (existing) return this._replay(existing, normalizedItems, locationId);

        const off = await this._qrRefusal(businessProfileId);
        if (off) throw off;

        const now = new Date();
        try {
            const sale = await this.prisma.$transaction(async (tx) => {
                await this.pos._validateOrderContext(tx, businessProfileId, locationId, null);
                const computed = await this.pos._priceItems(tx, businessProfileId, normalizedItems, locationId);
                // Stock is taken at payment, but a sale the shelf cannot cover
                // is refused now rather than shown to a customer as payable.
                const needed = new Map();
                for (const line of computed.items) needed.set(line.productId, (needed.get(line.productId) || 0) + line.quantity);
                for (const line of computed.items) {
                    if (line.trackedStockQty != null && line.trackedStockQty < needed.get(line.productId)) {
                        throw new PosInsufficientStockError(`Insufficient stock for product: ${line.name}`, { productId: line.productId, name: line.name });
                    }
                }
                const taxResult = await this.pos._computeTax(tx, businessProfileId, computed.subtotal);
                const tax = new Prisma.Decimal(taxResult.taxTotal).toDecimalPlaces(GHS_DP, Prisma.Decimal.ROUND_HALF_UP);
                const total = computed.subtotal.plus(tax);
                return tx.tillQrSale.create({
                    data: {
                        businessProfileId,
                        orderRef: newOrderRef(),
                        token: newToken(),
                        status: STATUS.WAITING,
                        currency: POS_SETTLEMENT_CONTRACT.orderCurrency,
                        subtotalGhs: computed.subtotal,
                        taxGhs: tax,
                        amountGhs: total,
                        lines: computed.items.map((line) => ({
                            productId: line.productId,
                            name: line.name,
                            quantity: line.quantity,
                            unitPriceGhs: line.unitPriceGhs.toFixed(GHS_DP),
                            lineTotalGhs: line.lineTotalGhs.toFixed(GHS_DP),
                        })),
                        taxLines: saleTax.taxLinesForResponse(taxResult.lines, 'GHS'),
                        locationId: locationId || null,
                        idempotencyKey,
                        createdById: Number(actorId),
                        expiresAt: new Date(now.getTime() + SALE_TTL_MS),
                    },
                });
            });
            logger.info({ businessProfileId, actorId, saleId: sale.id }, '[TillQr] sale waiting for payment');
            return { sale: await this.tillView(sale), duplicate: false };
        } catch (err) {
            if (err?.code === 'P2002') {
                const raced = await this.prisma.tillQrSale.findUnique({
                    where: { businessProfileId_idempotencyKey: { businessProfileId, idempotencyKey } },
                });
                if (raced) return this._replay(raced, normalizedItems, locationId);
            }
            throw err;
        }
    }

    async _replay(existing, normalizedItems, locationId) {
        if (!sameRequest(existing, normalizedItems, locationId)) {
            throw validation('Idempotency key already used for a different till sale.');
        }
        const settled = await this._settleExpiry(existing);
        return { sale: await this.tillView(settled), duplicate: true };
    }

    async _ownSale(businessProfileId, id) {
        if (typeof id !== 'string' || id.length === 0 || id.length > 64) throw refusal('Sale not found.', 'TILL_SALE_NOT_FOUND', 404);
        const sale = await this.prisma.tillQrSale.findFirst({ where: { id, businessProfileId } });
        if (!sale) throw refusal('Sale not found.', 'TILL_SALE_NOT_FOUND', 404);
        return sale;
    }

    /** GET /pos/qr-sale/:id — what the till polls. */
    async getSale({ businessProfileId, id }) {
        const sale = await this._settleExpiry(await this._ownSale(businessProfileId, id));
        return { sale: await this.tillView(sale) };
    }

    /** POST /pos/qr-sale/:id/cancel. Cancelling twice is fine; a paid sale cannot be. */
    async cancelSale({ businessProfileId, id, actorId }) {
        const sale = await this._ownSale(businessProfileId, id);
        const now = new Date();
        const claimed = await this.prisma.tillQrSale.updateMany({
            where: { id: sale.id, status: STATUS.WAITING },
            data: { status: STATUS.CANCELLED, cancelledAt: now, cancelledById: Number(actorId) },
        });
        const after = await this.prisma.tillQrSale.findUnique({ where: { id: sale.id } });
        if (claimed.count !== 1 && after.status === STATUS.PAID) {
            throw refusal('This sale is already paid. Refund it from the order instead.', 'TILL_SALE_ALREADY_PAID', 409,
                { sale: await this.tillView(after) });
        }
        return { sale: await this.tillView(after) };
    }

    // ── The customer's side (/api/till-pay) ─────────────────────────────────

    async _saleByToken(token) {
        if (typeof token !== 'string' || !TOKEN_PATTERN.test(token)) throw refusal('This till code was not found.', 'TILL_SALE_NOT_FOUND', 404);
        const sale = await this.prisma.tillQrSale.findUnique({ where: { token } });
        if (!sale) throw refusal('This till code was not found.', 'TILL_SALE_NOT_FOUND', 404);
        return this._settleExpiry(sale);
    }

    async _feeFor(amount) {
        const escrowService = require('../escrowService');
        const settings = await this.prisma.globalSettings.findUnique({ where: { id: 1 } });
        const pct = escrowService.resolveGhsEscrowFeePct(settings);
        const fee = new Prisma.Decimal(String(amount)).times(pct).toDecimalPlaces(GHS_DP, Prisma.Decimal.ROUND_HALF_UP);
        return fee;
    }

    /** GET /api/till-pay/:token — what the customer is asked to pay. */
    async readForCustomer({ token }) {
        const sale = await this._saleByToken(token);
        if (sale.status === STATUS.EXPIRED) {
            throw refusal('This till code has expired. Ask the cashier for a new one.', 'TILL_SALE_EXPIRED', 410);
        }
        const store = await this.prisma.businessProfile.findUnique({
            where: { id: sale.businessProfileId },
            select: { id: true, businessName: true, logoUrl: true },
        });
        const fee = await this._feeFor(sale.amountGhs);
        return {
            sale: {
                storeName: store?.businessName || null,
                storeId: sale.businessProfileId,
                storeLogoUrl: store?.logoUrl || null,
                orderRef: sale.orderRef,
                currency: 'GHS',
                lines: linesOf(sale),
                subtotalGhs: ghs(sale.subtotalGhs),
                taxGhs: ghs(sale.taxGhs),
                amountGhs: ghs(sale.amountGhs),
                // The cedi escrow fee is the customer's, as on every cedi store
                // order: what the wallet is charged is amount + fee.
                feeGhs: fee.toFixed(GHS_DP),
                payGhs: new Prisma.Decimal(String(sale.amountGhs)).plus(fee).toFixed(GHS_DP),
                status: sale.status,
                expiresAt: sale.expiresAt,
            },
        };
    }

    /**
     * POST /api/till-pay/:token/pay. `authorize(tx)` spends the caller's
     * step-up grant inside the transaction (a no-op when step-up is not
     * enforced and require2FA already checked the second factor).
     */
    async pay({ token, payerId, authorize = null }) {
        const escrowService = require('../escrowService');
        const ghsPostings = require('../ghsEscrowPostings');
        const { ghsWalletReconciliation } = require('../../src/services/nativeGhsWalletService');

        const sale = await this._saleByToken(token);
        this._refuseUnpayable(sale, payerId);

        const store = await this.prisma.businessProfile.findUnique({
            where: { id: sale.businessProfileId },
            select: { id: true, userId: true, isSuspended: true, businessName: true },
        });
        if (!store) throw refusal('This till code was not found.', 'TILL_SALE_NOT_FOUND', 404);
        if (store.isSuspended) throw refusal('This store is suspended and cannot take payments.', 'STORE_SUSPENDED', 409);
        if (store.userId === payerId) throw refusal('You cannot pay your own store.', 'OWN_STORE', 409);

        const off = await this._qrRefusal(sale.businessProfileId);
        if (off) throw off;
        await escrowService.assertNativeGhsPurchaseEnabled(this.prisma);

        // The cedi twin of the pre-flight every cedi escrow funding runs: the
        // payer's cedi projection must equal their cedi ledger before any of
        // it is spent (read-only, outside the transaction).
        const preflight = await ghsWalletReconciliation({ db: this.prisma, userId: payerId });
        if (!preflight.reconciled) {
            throw refusal('Your cedi wallet is being checked and cannot pay right now. Nothing was charged.', 'GHS_WALLET_UNRECONCILED', 409);
        }

        const settings = await this.prisma.globalSettings.findUnique({ where: { id: 1 } });
        const fundedExpiryDays = settings && settings.escrowFundedExpiryDays != null
            ? Number(settings.escrowFundedExpiryDays) : escrowService.FUNDED_EXPIRY_DAYS;
        const reference = crypto.randomUUID();
        const orderId = crypto.randomUUID();
        const lines = linesOf(sale);

        const result = await this.prisma.$transaction(async (tx) => {
            // 1. The second factor, spent with the money or not at all.
            if (authorize) await authorize(tx);
            // 2. The cedi purchase switch, read inside the transaction that pays.
            await escrowService.assertNativeGhsPurchaseEnabled(tx);

            // 3. THE CLAIM: one payer wins; the loser changes nothing.
            const now = new Date();
            const claim = await tx.tillQrSale.updateMany({
                where: { id: sale.id, status: STATUS.WAITING, expiresAt: { gt: now } },
                data: { status: STATUS.PAID, paidAt: now, paidById: payerId, orderId },
            });
            if (claim.count !== 1) {
                const current = await tx.tillQrSale.findUnique({ where: { id: sale.id } });
                this._refuseUnpayable({ ...current, status: statusOf(current, now) }, payerId);
                throw refusal('This sale can no longer be paid.', 'TILL_SALE_STATE_CHANGED', 409);
            }

            // 4. Stock, taken now (a product's own count, and recipe ingredients).
            const stockLines = [];
            for (const line of lines) {
                const product = await tx.businessProduct.findFirst({
                    where: { id: line.productId, businessProfileId: sale.businessProfileId },
                    select: { stockQty: true },
                });
                stockLines.push({ productId: line.productId, name: line.name, quantity: line.quantity, trackedStockQty: product ? product.stockQty : 0 });
            }
            await this.pos._consumeInventory(tx, sale.businessProfileId, stockLines);

            // 5. The cedi escrow and its ticket (services/ghsStoreEscrowService).
            const ticket = await tx.ticket.create({
                data: {
                    creatorId: payerId,
                    counterpartyId: store.userId,
                    name: `Counter sale — ${sale.orderRef}`.slice(0, 80),
                    type: 'ESCROW',
                    targetAmount: sale.amountGhs,
                    targetCurrency: 'GHS',
                    status: 'OPEN',
                    businessProfileId: store.id,
                    lastActivityAt: now,
                },
            });
            const escrow = await escrowService.createGhsEscrow(tx, {
                ticketId: ticket.id,
                payerId,
                payeeId: store.userId,
                amountGhs: sale.amountGhs,
                deliveryTerms: `Counter sale ${sale.orderRef} at ${store.businessName}, handed over at the counter.`.slice(0, 1000),
            });

            // 6. The order: the customer's, already handed over.
            const order = await tx.businessOrder.create({
                data: {
                    id: orderId,
                    businessProfileId: sale.businessProfileId,
                    customerId: payerId,
                    status: 'DELIVERED',
                    orderRef: sale.orderRef,
                    title: `POS Sale (${PAYMENT_METHOD})`,
                    currency: 'GHS',
                    amountGhs: sale.amountGhs,
                    amountUsdc: null,
                    paymentMethod: PAYMENT_METHOD,
                    escrowId: escrow.id,
                    ticketId: ticket.id,
                    deliveredAt: now,
                    deliveryNotes: 'Handed over at the counter.',
                },
            });
            await tx.businessOrderItem.createMany({
                data: lines.map((line) => ({
                    orderId: order.id,
                    productId: line.productId,
                    name: line.name,
                    quantity: line.quantity,
                    unitPrice: null,
                    lineTotal: null,
                    unitPriceGhs: new Prisma.Decimal(line.unitPriceGhs),
                    lineTotalGhs: new Prisma.Decimal(line.lineTotalGhs),
                })),
            });

            // 7. Fund the escrow from the cedi wallet: the same DRAFT -> FUNDED
            //    claim and the same posting as POST /api/escrow/fund. The store's
            //    side is satisfied at once, as markDelivered records it.
            const funded = await tx.smartEscrow.updateMany({
                where: { id: escrow.id, status: 'DRAFT', payerId, currency: ghsPostings.SETTLEMENT_CURRENCY },
                data: {
                    status: 'FUNDED',
                    fundedAt: now,
                    expiresAt: new Date(now.getTime() + fundedExpiryDays * 24 * 60 * 60 * 1000),
                    fundTxHash: reference,
                    fundingSource: ghsPostings.acceptedFundingSource(null),
                    payeeSatisfied: true,
                },
            });
            if (funded.count !== 1) throw refusal('The payment could not be held. Nothing was charged.', 'ESCROW_STATE_CHANGED', 409);
            const amounts = await ghsPostings.fundGhsEscrowTx(tx, escrow, { reference });

            // 8. The store's books: the same INCOME/SALES cedi row as a cash sale.
            await tx.businessLedgerEntry.create({
                data: {
                    businessProfileId: sale.businessProfileId,
                    type: 'INCOME',
                    category: 'SALES',
                    description: `POS Sale (${sale.orderRef} - ${PAYMENT_METHOD})`,
                    currency: 'GHS',
                    amount: null,
                    amountGhs: sale.amountGhs,
                    sourceType: 'POS_SALE',
                    sourceId: order.id,
                    metadata: {
                        orderRef: sale.orderRef,
                        paymentMethod: PAYMENT_METHOD,
                        currency: 'GHS',
                        settlement: 'CEDI_ESCROW',
                        escrowId: escrow.id,
                        tillQrSaleId: sale.id,
                        subtotal: ghs(sale.subtotalGhs),
                        tax: ghs(sale.taxGhs),
                        taxLines: sale.taxLines || [],
                        items: lines.length,
                        locationId: sale.locationId || null,
                    },
                },
            });
            await tx.tillQrSale.update({ where: { id: sale.id }, data: { escrowId: escrow.id } });
            const paid = await tx.tillQrSale.findUnique({ where: { id: sale.id } });
            return { paid, order, escrowId: escrow.id, fee: amounts.fee, total: amounts.total };
        });

        logger.info({ saleId: sale.id, orderId: result.order.id, payerId }, '[TillQr] sale paid');
        setImmediate(() => {
            try {
                require('../bizNotificationService').notifyOrderEvent(this.prisma, {
                    escrowId: result.escrowId, type: 'ORDER_FUNDED',
                }).catch((err) => logger.warn({ err: err && err.message }, '[TillQr] store notification'));
            } catch (err) {
                logger.warn({ err: err && err.message }, '[TillQr] store notification');
            }
        });

        const view = await this.readPaidForCustomer(result.paid, store);
        return {
            sale: { ...view, feeGhs: result.fee.toFixed(GHS_DP), paidGhs: result.total.toFixed(GHS_DP) },
            order: { id: result.order.id, orderRef: result.order.orderRef, escrowId: result.escrowId },
        };
    }

    async readPaidForCustomer(sale, store) {
        return {
            storeName: store?.businessName || null,
            storeId: sale.businessProfileId,
            orderRef: sale.orderRef,
            currency: 'GHS',
            lines: linesOf(sale),
            subtotalGhs: ghs(sale.subtotalGhs),
            taxGhs: ghs(sale.taxGhs),
            amountGhs: ghs(sale.amountGhs),
            status: sale.status,
            paidAt: sale.paidAt,
            expiresAt: sale.expiresAt,
        };
    }

    _refuseUnpayable(sale, payerId) {
        const status = statusOf(sale);
        if (status === STATUS.PAID) {
            throw refusal('This sale is already paid.', 'TILL_SALE_ALREADY_PAID', 409, { paidByYou: sale.paidById === payerId });
        }
        if (status === STATUS.EXPIRED) throw refusal('This till code has expired. Ask the cashier for a new one.', 'TILL_SALE_EXPIRED', 410);
        if (status === STATUS.CANCELLED) throw refusal('The cashier cancelled this sale. Nothing was charged.', 'TILL_SALE_CANCELLED', 409);
    }
}

/**
 * The one response for a till-pay or QR-sale failure. Typed refusals keep
 * their code and status; the cedi wallet's own refusals keep theirs; anything
 * else is a 500 with nothing from the underlying error.
 */
function applyTillQrErrorResponse(res, err) {
    if (err instanceof PosOrderError) {
        return res.status(err.statusCode).json({ ...(err.details || {}), success: false, code: err.code, message: err.message });
    }
    const known = {
        GHS_INSUFFICIENT_BALANCE: 400,
        NATIVE_GHS_PURCHASE_DISABLED: 503,
        GHS_WALLET_UNRECONCILED: 409,
        ESCROW_STATE_CHANGED: 409,
    };
    if (err && known[err.code]) {
        const body = { success: false, code: err.code, message: err.message };
        if (err.code === 'GHS_INSUFFICIENT_BALANCE') {
            Object.assign(body, {
                requiredGhs: err.requiredGhs ?? err.details?.requiredGhs ?? null,
                availableGhs: err.availableGhs ?? err.details?.availableGhs ?? null,
            });
        }
        return res.status(known[err.code]).json(body);
    }
    logger.error({ err: err && err.message, code: err && err.code }, '[TillQr] unexpected failure');
    return res.status(500).json({ success: false, code: 'TILL_INTERNAL_ERROR', message: 'The till sale could not be processed. Nothing was charged.' });
}

module.exports = {
    TillQrSaleService,
    applyTillQrErrorResponse,
    QR_TEXT_PREFIX,
    SALE_TTL_MS,
    STATUS,
    statusOf,
};
