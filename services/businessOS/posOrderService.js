'use strict';

const crypto = require('crypto');
const tillUnits = require('./tillUnits');
const logger = require('../../src/config/logger');
const { Prisma } = require('@prisma/client');
const { parseExactDecimal, toFixed8 } = require('../../utils/exactInvoiceMath');
const priceService = require('../businessPriceService');
const { readOrderAmount, readOrderLineAmount } = require('../../src/lib/businessOrderCurrency');
const saleTax = require('./saleTax');
const { newBillNumber } = require('../billNumber');
const kitchen = require('./kitchenRoutingService');
const orderTickets = require('./orderTicketService');
const { TILL_ORDER_REF_PREFIX, tillOrdersOnly } = require('../../src/lib/tillOrder');
const { priceConfiguredGhsLine, selectionOf } = require('../storefrontCheckoutLines');
const { chosenSize, changeSize } = require('../sizeStock');
const { isTestingBusiness } = require('../testingBusiness');

// =============================================================================
// TILL (POS) SETTLEMENT CONTRACT
//
// A till sale is a walk-in CASH sale in cedis. What is true of every sale this
// service records:
//   • The order states its currency: BusinessOrder.currency = 'GHS', amountGhs
//     exact to the pesewa, amountUsdc NULL. The pairing is a database CHECK
//     (prisma/sql/2026-11-15-business-order-currency-contract.sql).
//   • Every line is priced from the merchant's own CONFIRMED cedi price
//     (BusinessPrice, through businessPriceService.resolveEffectiveGhsPrices).
//     There is no USDC fallback and no conversion: one line without an eligible
//     cedi price refuses the whole sale (GHS_PRICE_UNAVAILABLE), nothing written.
//   • Lines carry cedi money in cedi columns (unitPriceGhs / lineTotalGhs), never
//     in unitPrice / lineTotal, which every reader treats as USDC
//     (prisma/sql/2026-11-28-business-order-item-currency-contract.sql).
//   • Tax is every default tax preset of the business, oldest first, on the
//     cedi subtotal, each line rounded HALF_UP to the pesewa: the same rule as
//     the dine-in cash close (services/businessOS/saleTax.js). A flat preset in
//     another currency is returned in `taxLines` as not applied, with the
//     reason; one with no currency applies in cedis, marked currencyAssumed.
//   • A till sale belongs to no one: customerId is NULL, so it appears in no
//     customer's history and unlocks no review. A sale that names a customer is
//     refused: a cashier must not be able to put a purchase on somebody's
//     account. The customer may have the basket and the receipt on their phone,
//     by their own yes (services/till): the sale then names that basket.
//   • Every new sale carries an idempotency key, looked up within the business
//     only. The database holds it to exactly once per business for walk-in
//     sales (a partial unique index, installed by the currency overlay).
//   • The merchant's income is ONE native-GHS ledger row (currency 'GHS', amount
//     NULL, amountGhs) written in the SAME serializable transaction as the
//     order, its lines and the stock decrement. They commit together or not at
//     all.
//   • Cash goes from the customer's hand to the merchant's drawer. Azaman never
//     holds it and takes nothing from it: no platform fee, no escrow, no wallet
//     movement and no profit-log row, exactly as the dine-in cash close.
//
// What stays refused:
//   • AZM and SPLIT, permanently (POS_PAYMENT_METHOD_UNSUPPORTED). AZM is
//     loyalty value, not a settlement currency: the code that used to be here
//     debited the CASHIER's personal azmBalance to pay for a CUSTOMER's sale.
//   • A tip (POS_TIP_UNSUPPORTED). BusinessOrder has no tip column, so a tip
//     could only be folded into the sale total and booked as the merchant's
//     sales income, which is not what a tip is.
//   • An option with no cedi price of its own (GHS_OPTION_PRICE_UNAVAILABLE).
//     A line names its size and add-ons by their group, as `variants` (or
//     `selection`), exactly as the basket does, and is priced by the basket's
//     code (storefrontCheckoutLines).
//   • A size that must be chosen and was not (INVALID_PRODUCT_OPTIONS), and a
//     product kept at one branch when several exist and none was named
//     (BRANCH_REQUIRED). With one branch, that branch is where it was sold.
//
// A sale of food makes its kitchen ticket in the same transaction
// (services/businessOS/orderTicketService): one sale, one ticket, also when
// the till asks again.
//
// The contract is a CODE gate and not an environment flag. It is deliberately
// TWO conditions — `enabled` alone cannot open the till, because a contract
// with no currency cannot represent a sale. Two more are read from the
// database on every sale: the owner's switch (GlobalSettings.posCashTillEnabled,
// off by default) and the cedi line columns, which must exist. Until the
// release overlay (infra/install-business-currency-overlay.js) has run and the
// owner has opened the till, a new sale is refused with
// POS_SETTLEMENT_NOT_ENABLED and nothing is written.
//
// One of Azaman's own testing businesses (services/testingBusiness) does not wait
// for the owner's switch, so the till can be tried before it opens for anybody.
// Its sales are marked `testing` in the ledger's metadata, and its receipts and
// baskets say so. No money moves: cash is only written down.
// =============================================================================
const POS_SETTLEMENT_CONTRACT = Object.freeze({
    enabled: true,
    orderCurrency: 'GHS',
});

// The only way to pay at the till. Not configuration: adding a method means
// writing a truthful settlement for it first.
const POS_SETTLEMENT_METHODS = Object.freeze(['CASH']);

const POS_SETTLEMENT_REFUSAL_CODE = 'POS_SETTLEMENT_NOT_ENABLED';
const POS_PAYMENT_METHOD_UNSUPPORTED_CODE = 'POS_PAYMENT_METHOD_UNSUPPORTED';
const POS_VALIDATION_CODE = 'POS_VALIDATION_ERROR';
const POS_INTERNAL_CODE = 'POS_INTERNAL_ERROR';
const POS_GHS_PRICE_UNAVAILABLE_CODE = 'GHS_PRICE_UNAVAILABLE';
const POS_OPTION_PRICE_UNAVAILABLE_CODE = 'GHS_OPTION_PRICE_UNAVAILABLE';
const POS_TIP_UNSUPPORTED_CODE = 'POS_TIP_UNSUPPORTED';
const POS_OPTIONS_INVALID_CODE = 'INVALID_PRODUCT_OPTIONS';
const POS_BRANCH_REQUIRED_CODE = 'BRANCH_REQUIRED';
const POS_INSUFFICIENT_CASH_CODE = 'POS_INSUFFICIENT_CASH';
const POS_INSUFFICIENT_STOCK_CODE = 'POS_INSUFFICIENT_STOCK';

/**
 * A typed, client-safe POS refusal. Carries the status the API must return and,
 * optionally, `details`: extra client-safe fields for the response body (the
 * products a refusal is about, the exact amounts of a cash shortfall).
 */
class PosOrderError extends Error {
    constructor(message, code, statusCode, details = null) {
        super(message);
        this.name = 'PosOrderError';
        this.code = code;
        this.statusCode = statusCode;
        this.details = details;
    }
}

/** A request-shaped problem: the client sent something invalid. */
class PosOrderValidationError extends PosOrderError {
    constructor(message) {
        super(message, POS_VALIDATION_CODE, 400);
        this.name = 'PosOrderValidationError';
    }
}

/** POS settlement is unavailable. NOT a validation error, NOT a success. */
class PosSettlementNotEnabledError extends PosOrderError {
    constructor() {
        super(
            'POS settlement is not available: this deployment cannot yet record a POS sale in a '
            + 'truthful order currency. No order was created, no payment was taken and no stock was '
            + 'moved.',
            POS_SETTLEMENT_REFUSAL_CODE,
            422,
        );
        this.name = 'PosSettlementNotEnabledError';
    }
}

/** AZM is loyalty value, not a settlement currency, and stays unavailable. */
class PosPaymentMethodUnsupportedError extends PosOrderError {
    constructor(method) {
        super(
            `Payment method ${method} is not supported for POS settlement. AZM is loyalty value, `
            + 'not a settlement currency, and no AZM wallet, conversion or redemption exists for a '
            + 'POS sale.',
            POS_PAYMENT_METHOD_UNSUPPORTED_CODE,
            422,
        );
        this.name = 'PosPaymentMethodUnsupportedError';
        this.paymentMethod = method;
    }
}

/**
 * At least one line has no confirmed cedi price. The whole sale is refused:
 * there is no USDC fallback and no conversion, and a sale with one line
 * silently dropped or priced in another currency would not be the sale the
 * customer is paying for.
 */
class PosGhsPriceUnavailableError extends PosOrderError {
    constructor(products) {
        const names = products.map((p) => p.name).join(', ');
        super(
            `No confirmed GHS price for: ${names}. Set and confirm a cedi price before selling `
            + `${products.length === 1 ? 'this item' : 'these items'} at the till. Nothing was recorded.`,
            POS_GHS_PRICE_UNAVAILABLE_CODE,
            422,
            { currency: 'GHS', products },
        );
        this.name = 'PosGhsPriceUnavailableError';
    }
}

/** A line picks an option with no confirmed cedi price, or names it in a way nobody can price. */
class PosOptionPriceUnavailableError extends PosOrderError {
    constructor(productIds, message) {
        super(
            `${message || 'An option on this sale has no price in cedis yet. Set its price in the product, then sell it.'} Nothing was recorded.`,
            POS_OPTION_PRICE_UNAVAILABLE_CODE,
            422,
            { currency: 'GHS', productIds },
        );
        this.name = 'PosOptionPriceUnavailableError';
    }
}

/** A size or option was not chosen, or is not one of the product's. */
class PosOptionsInvalidError extends PosOrderError {
    constructor(product, message) {
        super(`${product.name}: ${message} Nothing was recorded.`, POS_OPTIONS_INVALID_CODE, 400, { productId: product.id, name: product.name });
        this.name = 'PosOptionsInvalidError';
    }
}

/** A tip cannot be recorded truthfully on a till sale (no tip column). */
class PosTipUnsupportedError extends PosOrderError {
    constructor() {
        super(
            'A tip cannot be recorded on a till sale: it would be booked as sales income of the '
            + 'business. Take the sale without a tip. Nothing was recorded.',
            POS_TIP_UNSUPPORTED_CODE,
            422,
            { currency: 'GHS' },
        );
        this.name = 'PosTipUnsupportedError';
    }
}

/** Cash handed over does not cover the total. Amounts are exact cedi strings. */
class PosInsufficientCashError extends PosOrderError {
    constructor({ required, received }) {
        super('Insufficient cash received.', POS_INSUFFICIENT_CASH_CODE, 400, {
            currency: 'GHS',
            required: required.toFixed(2),
            received: received.toFixed(2),
            shortBy: required.minus(received).toFixed(2),
        });
        this.name = 'PosInsufficientCashError';
    }
}

/** Tracked stock (a product's own, or a recipe ingredient's) cannot cover the sale. */
class PosInsufficientStockError extends PosOrderError {
    constructor(message, details) {
        super(message, POS_INSUFFICIENT_STOCK_CODE, 409, details);
        this.name = 'PosInsufficientStockError';
    }
}

const posValidation = (message) => new PosOrderValidationError(message);

// The idempotency key a till sale is identified by: a plain string of visible
// ASCII, no spaces, 1 to 128 characters (a UUID is 36). Anything else is
// refused before it reaches a query.
const IDEMPOTENCY_KEY_MAX_LENGTH = 128;
const IDEMPOTENCY_KEY_PATTERN = /^[\x21-\x7E]+$/;
const validIdempotencyKey = (key) => typeof key === 'string'
    && key.length >= 1 && key.length <= IDEMPOTENCY_KEY_MAX_LENGTH
    && IDEMPOTENCY_KEY_PATTERN.test(key);

/**
 * The single response contract for a POS order failure, shared by the canonical
 * router and the legacy delegation routes.
 *
 * Typed POS errors answer with their own status and stable code. Anything else
 * is an infrastructure/database failure and answers 500 — never 400, because a
 * broken database is not a client mistake — with no message, stack or secret
 * from the underlying error.
 */
function applyPosErrorResponse(res, err) {
    if (err instanceof PosOrderError || err instanceof tillUnits.TillUnitError) {
        // `details` first: it can add fields but never restate the envelope.
        const body = { ...(err.details || {}), success: false, code: err.code, message: err.message };
        if (err.code === POS_SETTLEMENT_REFUSAL_CODE) {
            body.settlement = { available: false, currency: null };
        }
        return res.status(err.statusCode).json(body);
    }
    logger.error({ err: err && err.message, code: err && err.code }, '[POS] unexpected order failure');
    return res.status(500).json({
        success: false,
        code: POS_INTERNAL_CODE,
        message: 'POS order could not be processed.',
    });
}

const isPosOrderError = (err) => err instanceof PosOrderError;

const SERIALIZABLE_RETRY_LIMIT = 3;
const SERIALIZABLE_BACKOFF_MS = 10;
const { isTransactionConflict: isSerializableConflict } = require('../../utils/transactionConflict');
const waitForRetry = (attempt) => new Promise((resolve) => setTimeout(resolve, SERIALIZABLE_BACKOFF_MS * (2 ** attempt)));

// r39/P0 — STRICT EXACT-DECIMAL money parsing for every client-supplied POS
// monetary input. Same authority as the dine-in cash close: exponent
// strings, whitespace padding, NaN/Infinity, negatives and >8dp fractional
// floats are all rejected BEFORE they can reach economic arithmetic.
const parsePosMoney = (value, field) => {
    if (value === null || value === undefined || value === '') return new Prisma.Decimal(0);
    if (typeof value === 'string' && value !== value.trim()) {
        throw posValidation(`${field}: whitespace-padded values are rejected.`);
    }
    try {
        return parseExactDecimal(value, field);
    } catch (e) {
        throw posValidation(`${field} must be a finite non-negative exact decimal (<= 8 decimals, no exponent, no padding).`);
    }
};

// The pesewa is the smallest unit of a cedi sale. This is the ONE rounding in
// the till's money path, applied to the tax and nowhere else: prices are
// already exact 2dp and the cash handed over is refused if it is not.
const GHS_DP = 2;
const toPesewaExact = (dec) => new Prisma.Decimal(dec).toDecimalPlaces(GHS_DP, Prisma.Decimal.ROUND_HALF_UP);

// A till line is a product, a quantity, and what was chosen for it by group
// (`selection` or `variants`). The other fields name a choice without its
// group, which nobody can price: they are refused, never dropped.
const LOOSE_OPTION_FIELDS = Object.freeze(['variant', 'modifiers', 'modifierGroups', 'options', 'addOns']);
const LINE_NOTE_MAX = 300;
const carriesSelection = (value) => {
    if (value === null || value === undefined || value === '' || value === false) return false;
    if (Array.isArray(value)) return value.length > 0;
    if (typeof value === 'object') return Object.keys(value).length > 0;
    return true;
};
const isPlain = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const namesLooseOptions = (item) => LOOSE_OPTION_FIELDS.some((field) => carriesSelection(item[field]))
    || ['selection', 'variants'].some((field) => carriesSelection(item[field]) && !isPlain(item[field]));
// What was chosen, with the groups in one order so a retry reads the same.
const chosenOf = (item) => {
    const chosen = [item.selection, item.variants].find((value) => isPlain(value) && Object.keys(value).length > 0);
    return chosen ? Object.fromEntries(Object.entries(chosen).sort(([a], [b]) => (a < b ? -1 : 1))) : null;
};
const lineNoteOf = (item) => {
    const note = item.note ?? item.notes;
    if (note === null || note === undefined || note === '') return null;
    if (typeof note !== 'string' || note.trim().length > LINE_NOTE_MAX) throw posValidation(`A note on a dish is at most ${LINE_NOTE_MAX} characters.`);
    return note.trim() || null;
};

// The cedi line columns are created by the release overlay, not by this code.
// Once seen they are never looked for again: a release only adds them.
const CEDI_LINE_SCHEMA_PROBE = `SELECT COUNT(*)::int AS n FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = 'BusinessOrderItem'
      AND (column_name IN ('unitPriceGhs', 'lineTotalGhs')
           OR (column_name IN ('unitPrice', 'lineTotal') AND is_nullable = 'YES'))`;
const CEDI_LINE_SCHEMA_COLUMNS = 4;
let cediLineSchemaSeen = false;

async function cediLineSchemaInstalled(client) {
    if (cediLineSchemaSeen) return true;
    // A client that cannot be asked cannot vouch for the schema: fail closed.
    if (typeof client?.$queryRawUnsafe !== 'function') return false;
    const rows = await client.$queryRawUnsafe(CEDI_LINE_SCHEMA_PROBE);
    // A column count, not money.
    if (Number(rows?.[0]?.n ?? 0) === CEDI_LINE_SCHEMA_COLUMNS) cediLineSchemaSeen = true;
    return cediLineSchemaSeen;
}

const settlementContractOpen = () => POS_SETTLEMENT_CONTRACT.enabled === true
    && typeof POS_SETTLEMENT_CONTRACT.orderCurrency === 'string'
    && POS_SETTLEMENT_CONTRACT.orderCurrency.length > 0;

// The owner's switch for the till: GlobalSettings.posCashTillEnabled, off by
// default and, like every money rollout flag, with no writer in this API. It
// is read on every sale, so the till can be closed while the service runs.
// Anything that cannot answer (no settings row, the column not installed
// yet, an error) means closed.
async function tillOpenedByOwner(client) {
    if (typeof client?.globalSettings?.findUnique !== 'function') return false;
    try {
        const settings = await client.globalSettings.findUnique({ where: { id: 1 }, select: { posCashTillEnabled: true } });
        return settings?.posCashTillEnabled === true;
    } catch {
        return false;
    }
}

/** One of Azaman's own testing businesses. What cannot be read is not one. */
async function isTestTill(client, businessProfileId) {
    if (typeof client?.businessProfile?.findUnique !== 'function') return false;
    return isTestingBusiness(client, businessProfileId).catch(() => false);
}

/**
 * The till takes a new sale only when the contract, the schema and the owner say
 * so; a testing business does not wait for the owner. { open, testing }
 */
async function tillDoor(client, businessProfileId) {
    const byOwner = settlementContractOpen() && await tillOpenedByOwner(client);
    const testing = settlementContractOpen() && await isTestTill(client, businessProfileId);
    return { open: (byOwner || testing) && await cediLineSchemaInstalled(client), testing };
}

function buildIdempotencyFingerprint({ businessProfileId, actorId, normalizedItems, paymentMethod, cash, requestedAzm, source, locationId, tableId, requestedCustomerId, tipAmount }) {
    // r39/P0 — money fields enter the fingerprint as their EXACT 8dp decimal
    // string forms, so one idempotency key can never be replayed against a
    // value that differs in the 7th/8th decimal (a lossy Number/float64 JSON
    // encoding would hide exactly that difference).
    // The fingerprint is unchanged by the cedi contract on purpose: the request
    // carries no currency (the contract decides it), and a sale committed
    // before the contract must still replay under its stored fingerprint.
    const canonical = {
        businessProfileId: String(businessProfileId),
        actorId: Number(actorId),
        items: [...normalizedItems]
            // A line without choices or a note reads as it always did, so an
            // older sale still replays.
            .map(({ productId, quantity, selection, note, serialNumbers }) => ({
                productId: String(productId), quantity: Number(quantity),
                ...(serialNumbers ? { serialNumbers } : {}),
                ...(selection ? { selection } : {}), ...(note ? { note } : {}),
            }))
            .sort((a, b) => a.productId.localeCompare(b.productId) || a.quantity - b.quantity
                || JSON.stringify(a).localeCompare(JSON.stringify(b))),
        paymentMethod,
        cash: toFixed8(cash),
        requestedAzm: toFixed8(requestedAzm),
        source: source ?? null,
        locationId: locationId ?? null,
        tableId: tableId ?? null,
        customerId: requestedCustomerId ?? null,
        tipAmount: toFixed8(tipAmount),
    };
    return crypto.createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

/** The lines a till sent: a product, a quantity, and what was chosen for it. */
function readTillItems(items) {
    if (items.some((item) => !item || typeof item !== 'object')) throw posValidation('Each item requires a valid productId and integer quantity from 1 to 50.');
    const read = items.map((item) => {
        const selection = chosenOf(item);
        const note = lineNoteOf(item);
        const quantity = Number(item.qty ?? item.quantity ?? 1);
        const serialNumbers = tillUnits.keys({ serialNumbers: item.serialNumbers, quantity });
        return {
            productId: item.productId, quantity,
            ...(serialNumbers.length ? { serialNumbers } : {}),
            ...(selection ? { selection } : {}), ...(note ? { note } : {}),
        };
    });
    for (const item of read) {
        if (!item.productId || !Number.isInteger(item.quantity) || item.quantity < 1 || item.quantity > 50) throw posValidation('Each item requires a valid productId and integer quantity from 1 to 50.');
    }
    return read;
}

/** A choice named without its group is refused, never dropped. */
function refuseLooseOptions(items) {
    const loose = items.filter(namesLooseOptions);
    if (loose.length > 0) {
        throw new PosOptionPriceUnavailableError([...new Set(loose.map((item) => String(item.productId)))],
            'Say which group each choice belongs to, for example Size: Large.');
    }
}

const lineForResponse = (line) => ({
    productId: line.productId,
    name: line.name,
    ...selectionOf(line),
    ...(line.note ? { note: line.note } : {}),
    quantity: line.quantity,
    unitPrice: line.unitPriceGhs.toFixed(GHS_DP),
    lineTotal: line.lineTotalGhs.toFixed(GHS_DP),
});

const QUOTE_LINES_MAX = 200;

const ticketAnswer = ({ id, ticketNumber, status }) => ({ id, ticketNumber, status });
/** The receipt's link for its QR, and whether it is on a customer's phone already. */
const receiptAnswer = ({ token, customerId }) => ({ url: require('../till/receipts').linkOf(token), kept: customerId !== null });

class PosOrderService {
    constructor(prisma, checkBranch) {
        this.prisma = prisma;
        this.checkBranch = checkBranch;
    }

    /**
     * Whether the till can record a sale right now, and in what. This is what
     * a client asks instead of assuming: `available` is false while the
     * contract is closed OR the cedi line columns have not been installed, and
     * then no currency and no method is offered. `testing: true` when it is the till
     * of a testing business: nothing sold there is real.
     */
    async getSettlement(businessProfileId) {
        const { open, testing } = await tillDoor(this.prisma, businessProfileId);
        return open
            ? { available: true, currency: POS_SETTLEMENT_CONTRACT.orderCurrency, methods: [...POS_SETTLEMENT_METHODS], ...(testing ? { testing } : {}) }
            : { available: false, currency: null, methods: [] };
    }

    /**
     * What these items come to if they were sold now, by the sale's own pricing and
     * tax. Nothing is written, no stock is held, and what is left is not looked at.
     */
    async quote({ businessProfileId, items, locationId = null }) {
        if (!Array.isArray(items) || items.length > QUOTE_LINES_MAX) throw posValidation(`Items are required, at most ${QUOTE_LINES_MAX} lines.`);
        const lines = readTillItems(items);
        refuseLooseOptions(items);
        const branchId = locationId || await this._onlyBranch(this.prisma, businessProfileId);
        const { subtotal, items: priced } = await this._priceItems(this.prisma, businessProfileId, lines, branchId);
        const tax = await this._computeTax(this.prisma, businessProfileId, subtotal);
        const taxTotal = toPesewaExact(tax.taxTotal);
        return {
            lines: priced.map(lineForResponse),
            subtotalGhs: subtotal.toFixed(GHS_DP), taxGhs: taxTotal.toFixed(GHS_DP), totalGhs: subtotal.plus(taxTotal).toFixed(GHS_DP),
            taxLines: saleTax.taxLinesForResponse(tax.lines, POS_SETTLEMENT_CONTRACT.orderCurrency).filter((line) => line.applied).map(({ name, amount }) => ({ name, amount })),
        };
    }

    async createOrder(args) {
        const {
            businessProfileId, actorId, items, paymentMethod = 'CASH', cashGiven,
            azmAmount, idempotencyKey, source, locationId, tableId, customerId,
            tipAmount, liveBasketId = null,
        } = args;
        if (!businessProfileId) throw posValidation('Business context required.');
        if (!actorId) throw posValidation('Authentication required.');
        if (!Array.isArray(items) || items.length === 0) throw posValidation('Items are required.');

        const pm = String(paymentMethod || 'CASH').toUpperCase();
        if (!['CASH', 'AZM', 'SPLIT'].includes(pm)) throw posValidation(`Invalid payment method: ${pm}`);
        const normalizedItems = readTillItems(items);
        if (args.impersonating && normalizedItems.some(line => line.serialNumbers)) {
            throw new PosOrderError('Use a workplace account to sell numbered stock.', 'SERIALS_FORBIDDEN', 403);
        }
        // r39/P0 — EXACT MONEY: cash/AZM/tip enter as Prisma.Decimal through
        // the strict parser and NEVER round-trip through JS float arithmetic.
        const cash = parsePosMoney(cashGiven || 0, 'cashGiven');
        const requestedAzm = parsePosMoney(azmAmount || 0, 'azmAmount');
        // r32/I: a tip is still PARSED through this validated path — bounded,
        // non-negative, part of the fingerprint — so a malformed tip answers
        // 'Invalid tip amount.' (pinned client contract) and a sale committed
        // with a tip before the cedi contract still replays under its key. A
        // NEW cedi sale with a tip is refused further down.
        let tip;
        try {
            tip = parsePosMoney(tipAmount || 0, 'tipAmount');
            if (tip.gt(new Prisma.Decimal(10000))) throw posValidation('Invalid tip amount.');
        } catch (e) {
            throw posValidation('Invalid tip amount.');
        }

        const requestedCustomerId = customerId == null ? null : Number(customerId);
        if (requestedCustomerId != null && (!Number.isInteger(requestedCustomerId) || requestedCustomerId < 1)) throw posValidation('Invalid customerId.');
        // A key that is sent must be a plain one before it reaches any query.
        // A NEW sale without one is refused further down; a request that names
        // one may still be the replay of a committed sale.
        if (idempotencyKey !== undefined && idempotencyKey !== null && !validIdempotencyKey(idempotencyKey)) {
            throw posValidation(`idempotencyKey must be a string of 1 to ${IDEMPOTENCY_KEY_MAX_LENGTH} visible characters, with no spaces.`);
        }
        const idempotencyFingerprint = idempotencyKey
            ? buildIdempotencyFingerprint({
                businessProfileId, actorId, normalizedItems, paymentMethod: pm,
                cash, requestedAzm, source, locationId, tableId, requestedCustomerId, tipAmount: tip,
            })
            : null;
        // (1) COMMITTED-ORDER REPLAY RUNS FIRST. A cashier recovering the result
        // of a sale that is already committed must get that sale back, whatever
        // has changed since (the catalogue, a price, the contract itself). It is
        // decided purely on the durable order row.
        const existing = await this._findIdempotentOrder(businessProfileId, idempotencyKey, idempotencyFingerprint);
        if (existing) return this._replayResult(existing);

        // (2) AZM/SPLIT are permanently unsupported, not merely gated: there is
        // no AZM settlement currency and no AZM wallet to pay from.
        if (pm !== 'CASH') throw new PosPaymentMethodUnsupportedError(pm);

        // (3) SETTLEMENT GATE — before inventory, order, ledger or any other
        // side effect. See POS_SETTLEMENT_CONTRACT.
        const racedCommitted = await this._refuseNewSettlement({ businessProfileId, idempotencyKey, idempotencyFingerprint });
        if (racedCommitted) return this._replayResult(racedCommitted);

        // (4) WHAT A NEW CEDI CASH SALE CANNOT CARRY. Each is refused outright
        // rather than dropped from the sale without the cashier knowing.
        if (!tip.isZero()) throw new PosTipUnsupportedError();
        refuseLooseOptions(items);
        // Sub-pesewa cash does not exist in a drawer. Postgres would round it to
        // the column scale silently, so it is refused here, where it is still exact.
        if (cash.decimalPlaces() > GHS_DP) throw posValidation('cashGiven must be a cedi amount with at most 2 decimal places.');
        // A walk-in sale belongs to no one. Naming a customer would put a
        // purchase on their account (their order history, a "verified
        // purchase" review) without them agreeing to it, so it is refused until
        // a customer-consent flow exists.
        if (requestedCustomerId != null) {
            throw posValidation('A till sale cannot be put on a customer\'s account yet. Ring it up as a walk-in sale, without customerId. Nothing was recorded.');
        }
        // Exactly once needs a key: without one, a retried request is a second sale.
        if (!idempotencyKey) throw posValidation('idempotencyKey is required for a till sale. Nothing was recorded.');

        const currency = POS_SETTLEMENT_CONTRACT.orderCurrency;
        // The prefix is what marks a till sale everywhere else (src/lib/tillOrder.js).
        const orderRef = await newBillNumber((ref) => this.prisma.businessOrder.findUnique({ where: { orderRef: ref } }), { prefix: TILL_ORDER_REF_PREFIX });
        // Counted outside the sale: two tills would otherwise refuse each other
        // over a number that is only a label.
        const ticketNumber = typeof this.prisma.kitchenOrder?.count === 'function'
            ? await kitchen.nextTicketNumber(this.prisma, businessProfileId, locationId) : null;
        for (let attempt = 0; attempt < SERIALIZABLE_RETRY_LIMIT; attempt += 1) {
            try {
                const result = await this.prisma.$transaction(async (tx) => {
                    const txExisting = await this._findIdempotentOrder(businessProfileId, idempotencyKey, idempotencyFingerprint, tx);
                    if (txExisting) return { order: txExisting, duplicate: true };
                    await this._validateOrderContext(tx, businessProfileId, locationId, tableId);
                    // Cedi prices, read at transaction time. Throws — and so
                    // rolls back with nothing written — if any line has none.
                    const branchId = locationId || await this._onlyBranch(tx, businessProfileId);
                    await this.checkBranch?.(tx, branchId, true);
                    const computed = await this._priceItems(tx, businessProfileId, normalizedItems, branchId);
                    const taxResult = await this._computeTax(tx, businessProfileId, computed.subtotal);
                    // A cedi sale settles to the pesewa. The subtotal is exact
                    // 2dp already (2dp prices x integer quantities); each tax
                    // line is rounded HALF_UP to the pesewa and the tax is their
                    // sum (already 2dp: the quantization below changes nothing),
                    // so the order, the ledger row and the receipt can never
                    // differ by a fraction.
                    const computedTax = toPesewaExact(taxResult.taxTotal);
                    const computedGrand = computed.subtotal.plus(computedTax);

                    // r39/P0 — ALL comparisons/settlement arithmetic run on
                    // Prisma.Decimal. The boundary is exact: cash one pesewa
                    // short is insufficient, cash equal to the total is
                    // sufficient and gives zero change.
                    if (cash.lt(computedGrand)) throw new PosInsufficientCashError({ required: computedGrand, received: cash });
                    const cashChange = cash.minus(computedGrand);

                    const ingredientsTaken = await this._consumeInventory(tx, businessProfileId, computed.items);

                    // A walk-in sale is recorded against no one: customerId is
                    // NULL. It used to be the cashier who rang it up, which put
                    // the sale in the cashier's own order history and let them
                    // post a "verified purchase" review of their own business.
                    // cashReceived / cashChange carry no currency of their own:
                    // they are in the ORDER's currency, so on this GHS order they
                    // are cedis, exact to the pesewa (see readOrderCash in
                    // src/lib/businessOrderCurrency.js). Zero change is stored as
                    // 0.00, not NULL: "no change was due" is a fact about the
                    // sale, not a missing value.
                    const order = await tx.businessOrder.create({ data: {
                        businessProfileId, customerId: null, status: 'COMPLETED', orderRef,
                        title: `POS Sale (${pm})`,
                        currency, amountGhs: computedGrand, amountUsdc: null,
                        paymentMethod: pm, idempotencyKey,
                        cashReceived: cash, cashChange, completedAt: new Date(),
                        ...(branchId ? { locationId: branchId } : {}),
                    } });
                    // Cedi lines in the cedi columns; the USDC line columns stay
                    // NULL (ck_businessorderitem_currency_shape).
                    // Keep the private evidence separate from variants, live baskets,
                    // kitchen tickets and receipts. Price resolution preserves line order.
                    const units = computed.items.map((item, index) => ({
                        productId: item.productId, quantity: item.quantity, size: item.size,
                        trackedStockQty: item.trackedStockQty,
                        ...(normalizedItems[index].serialNumbers ? {
                            id: crypto.randomUUID(), serialNumbers: normalizedItems[index].serialNumbers,
                        } : {}),
                    }));
                    await tx.businessOrderItem.createMany({ data: computed.items.map((item, index) => ({
                        ...(units[index].id ? { id: units[index].id } : {}),
                        orderId: order.id, productId: item.productId, name: item.name, quantity: item.quantity,
                        unitPrice: null, lineTotal: null,
                        unitPriceGhs: item.unitPriceGhs, lineTotalGhs: item.lineTotalGhs, ...selectionOf(item),
                        ...(item.note ? { notes: item.note } : {}),
                    })) });
                    const serialUnitCount = await tillUnits.record(tx, {
                        businessProfileId, locationId: branchId, orderId: order.id,
                        items: units, impersonating: args.impersonating,
                    });
                    const food = computed.items.filter((item) => item.food);
                    const ticket = food.length ? await orderTickets.writeTicket(tx, {
                        businessProfileId, orderId: order.id, lines: food, locationId: branchId || null, ticketNumber,
                        tableNumber: tableId ? (await tx.businessTable.findUnique({ where: { id: tableId }, select: { label: true } }))?.label : null,
                    }) : null;
                    // The financial record commits WITH the order or not at all.
                    // Native GHS income carries NO USDC amount: `amount` stays
                    // NULL and the cedi figure goes to its own column
                    // (ck_businessledgerentry_currency_shape). The whole total is
                    // the merchant's: Azaman takes no fee on cash it never holds.
                    await tx.businessLedgerEntry.create({ data: {
                        businessProfileId, type: 'INCOME', category: 'SALES', description: `POS Sale (${orderRef} - ${pm})`,
                        currency, amount: null, amountGhs: computedGrand,
                        sourceType: 'POS_SALE', sourceId: order.id,
                        metadata: {
                            orderRef, paymentMethod: pm, currency, source: source ?? null,
                            subtotal: computed.subtotal.toFixed(GHS_DP), tax: computedTax.toFixed(GHS_DP),
                            taxLines: saleTax.appliedLinesForLedger(taxResult.lines),
                            ...(taxResult.lines.some((l) => !l.applied) ? { taxLinesNotApplied: saleTax.notAppliedLinesForLedger(taxResult.lines) } : {}),
                            cashReceived: cash.toFixed(GHS_DP), cashChange: cashChange.toFixed(GHS_DP),
                            ...(serialUnitCount ? { serialUnitCount } : {}),
                            items: normalizedItems.length, locationId: branchId ?? undefined, tableId,
                            // The products whose counted stock this sale took
                            // (_consumeInventory); the rest are not counted.
                            // Undoing the sale gives back exactly these (tillUndoService).
                            ...(ingredientsTaken.length ? { ingredientsTaken } : {}),
                            stockTakenFor: [...new Set(computed.items.filter((i) => i.trackedStockQty != null).map((i) => i.productId))],
                            ...(idempotencyFingerprint ? { posIdempotencyFingerprint: idempotencyFingerprint } : {}),
                            ...(await isTestTill(tx, businessProfileId) ? { testing: true } : {}),
                        },
                    } });
                    // The receipt is the customer's who is on the basket at this moment.
                    // One the customer was let go of, or an unknown one, sells as to anybody.
                    const keeper = liveBasketId ? await require('../till/liveBasket').settle(tx, { basketId: liveBasketId, locationId: branchId, businessProfileId, cashierId: actorId, orderId: order.id }) : null;
                    const receipt = tx.tillReceipt ? await require('../till/receipts').writeReceipt(tx, { orderId: order.id, keeper }) : null;
                    return { order, ticket, receipt, serialUnitCount, duplicate: false, lines: computed.items, taxLines: taxResult.lines, computedSubtotal: computed.subtotal, computedTax, computedGrand, change: cashChange };
                }, { isolationLevel: 'Serializable' });
                logger.info({ businessProfileId, actorId, orderId: result.order.id, duplicate: result.duplicate }, '[POS] order settled atomically');
                if (result.duplicate) return this._replayResult(result.order);
                if (result.ticket) await kitchen.announce(this.prisma, [], { created: [result.ticket.id] });
                // Wire serialization ONLY at the response boundary: the internal
                // authority stays Decimal end-to-end, and every money value
                // leaves as an exact decimal string in `currency`.
                return {
                    order: result.order,
                    ...(result.serialUnitCount ? { serialUnitCount: result.serialUnitCount } : {}),
                    duplicate: false,
                    currency,
                    computedSubtotal: result.computedSubtotal.toFixed(GHS_DP),
                    computedTax: result.computedTax.toFixed(GHS_DP),
                    computedGrand: result.computedGrand.toFixed(GHS_DP),
                    change: result.change.toFixed(GHS_DP),
                    // Every default preset, applied or not: one that was not
                    // applied says why, so no tax is left out silently.
                    taxLines: saleTax.taxLinesForResponse(result.taxLines, currency),
                    ...(result.ticket ? { kitchenTicket: ticketAnswer(result.ticket) } : {}),
                    ...(result.receipt ? { receipt: receiptAnswer(result.receipt) } : {}),
                    lines: result.lines.map(lineForResponse),
                };
            } catch (error) {
                if (error?.code === 'P2002' && idempotencyKey) {
                    const replay = await this._findIdempotentOrder(businessProfileId, idempotencyKey, idempotencyFingerprint);
                    if (replay) return this._replayResult(replay);
                }
                if (!isSerializableConflict(error) || attempt === SERIALIZABLE_RETRY_LIMIT - 1) throw error;
                await waitForRetry(attempt);
            }
        }
        throw posValidation('Could not settle POS order after retries.');
    }

    /**
     * The answer for a sale that is ALREADY COMMITTED, rebuilt from durable rows
     * only: the order (its own currency and amount, through the one sanctioned
     * reader), its ledger row (the subtotal and tax the sale was recorded with)
     * and its lines. It never reprices and never reads the catalogue.
     *
     * Every money value is an exact decimal string in `currency`: 2dp for a GHS
     * sale, 8dp for a sale committed in USDC before the cedi contract. The
     * earlier code reported `amountUsdc || 0` here, which is 0 for a GHS sale.
     */
    async _replayResult(order, client = this.prisma) {
        const money = readOrderAmount(order);
        const dp = money.currency === 'GHS' ? GHS_DP : 8;
        const exact = (value) => new Prisma.Decimal(String(value)).toFixed(dp);
        const exactOrNull = (value) => (value === null || value === undefined ? null : exact(value));

        let recorded = {};
        if (client.businessLedgerEntry?.findFirst) {
            const entry = await client.businessLedgerEntry.findFirst({
                where: { sourceType: 'POS_SALE', sourceId: order.id, reversalOfId: null },
                select: { metadata: true },
            });
            recorded = entry?.metadata || {};
        }
        let lines = [];
        if (client.businessOrderItem?.findMany) {
            const items = await client.businessOrderItem.findMany({
                where: { orderId: order.id },
                orderBy: [{ createdAt: 'asc' }, { name: 'asc' }, { id: 'asc' }],
            });
            lines = items.map((item) => {
                const line = readOrderLineAmount(order, item);
                return {
                    productId: item.productId, name: item.name, ...(item.variants ? { variants: item.variants } : {}), ...(item.notes ? { note: item.notes } : {}),
                    quantity: item.quantity, unitPrice: line.unitPrice, lineTotal: line.lineTotal,
                };
            });
        }
        const ticket = client.kitchenOrder?.findUnique
            ? await client.kitchenOrder.findUnique({ where: { businessOrderId: order.id }, select: { id: true, ticketNumber: true, status: true } }) : null;
        const receipt = client.tillReceipt?.findUnique
            ? await client.tillReceipt.findUnique({ where: { orderId: order.id }, select: { token: true, customerId: true } }) : null;
        return {
            order,
            duplicate: true,
            ...(recorded.serialUnitCount ? { serialUnitCount: recorded.serialUnitCount } : {}),
            currency: money.currency,
            computedSubtotal: exactOrNull(recorded.subtotal),
            computedTax: exactOrNull(recorded.tax),
            computedGrand: exact(money.currency === 'GHS' ? order.amountGhs : order.amountUsdc),
            // No change recorded reads as none given, as it always has.
            change: exact(order.cashChange ?? 0),
            // As recorded with the sale; null for a sale that recorded none.
            taxLines: saleTax.taxLinesFromLedger(recorded, money.currency),
            ...(ticket ? { kitchenTicket: ticketAnswer(ticket) } : {}),
            ...(receipt ? { receipt: receiptAnswer(receipt) } : {}),
            lines,
        };
    }

    /**
     * Decide whether a NEW POS settlement may be created.
     *
     * Returns null when it may: the contract is open AND the cedi line columns
     * are installed. Otherwise it returns a COMMITTED order only in the narrow
     * race where another writer committed the same idempotency identity between
     * the replay lookup above and this call, so that recovery still wins over
     * the refusal; failing that it throws the typed refusal and the caller has
     * written nothing: no order, no ledger entry, no stock movement and no
     * idempotency claim — this service deduplicates on the durable order row,
     * so a refused attempt leaves nothing behind that could look committed or
     * in progress.
     */
    async _refuseNewSettlement({ businessProfileId, idempotencyKey, idempotencyFingerprint }) {
        if ((await tillDoor(this.prisma, businessProfileId)).open) {
            return null;
        }
        if (idempotencyKey) {
            const committedMeanwhile = await this._findIdempotentOrder(businessProfileId, idempotencyKey, idempotencyFingerprint);
            if (committedMeanwhile) return committedMeanwhile;
        }
        throw new PosSettlementNotEnabledError();
    }

    /**
     * Tax on the cedi subtotal: every default preset of the business, oldest
     * first, through the exact tax authority (services/businessOS/saleTax.js).
     * A flat preset stated in another currency is returned as not applied,
     * with the reason; one with no currency applies in cedis, marked
     * currencyAssumed. Each applied line is already rounded to the pesewa. A client with
     * no BusinessTaxPreset model (unit and compatibility adapters) has no
     * configured tax; a real Prisma transaction always has it.
     */
    async _computeTax(tx, businessProfileId, subtotal) {
        return saleTax.computeDefaultSaleTax(tx, businessProfileId, subtotal, POS_SETTLEMENT_CONTRACT.orderCurrency);
    }

    /**
     * The committed TILL sale this business already recorded under this key,
     * or null. Looked up within the business only: a key another business
     * used is its own and decides nothing here. (It was looked up across every
     * business, so another business using the same key refused this sale for
     * good.) And among till sales only (orderRef 'POS-', src/lib/tillOrder.js):
     * a storefront order that happens to carry the same key is not this sale
     * and is never replayed as one.
     */
    async _findIdempotentOrder(businessProfileId, idempotencyKey, fingerprint = null, client = this.prisma) {
        if (!idempotencyKey || !businessProfileId) return null;
        const existing = await client.businessOrder.findFirst({
            where: { businessProfileId, idempotencyKey, ...tillOrdersOnly() },
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        });
        if (!existing) return null;
        await this.checkBranch?.(client, existing.locationId);
        if (fingerprint && client.businessLedgerEntry?.findFirst) {
            // The sale's own row, never a reversal of it: a reversal shares the
            // source but carries no fingerprint, and reading it instead would
            // let the key be reused for a different request.
            const ledger = await client.businessLedgerEntry.findFirst({ where: { sourceType: 'POS_SALE', sourceId: existing.id, reversalOfId: null }, select: { metadata: true } });
            const storedFingerprint = ledger?.metadata?.posIdempotencyFingerprint;
            if (storedFingerprint && storedFingerprint !== fingerprint) throw posValidation('Idempotency key already used for a different POS request.');
        }
        return existing;
    }

    async _validateOrderContext(tx, businessProfileId, locationId, tableId) {
        if (tableId && !locationId) throw posValidation('tableId requires locationId.');
        if (locationId) {
            const location = await tx.businessLocation.findFirst({ where: { id: locationId, businessProfileId, isActive: true }, select: { id: true } });
            if (!location) throw posValidation('Invalid or inactive business location.');
        }
        if (tableId) {
            const table = await tx.businessTable.findFirst({ where: { id: tableId, locationId, isActive: true }, select: { id: true } });
            if (!table) throw posValidation('Invalid or inactive business table for location.');
        }
    }

    /** Where a sale that names no branch was made, when the business has just one. */
    async _onlyBranch(tx, businessProfileId) {
        if (typeof tx.businessLocation?.findMany !== 'function') return null;
        const branches = await tx.businessLocation.findMany({ where: { businessProfileId, isActive: true }, select: { id: true }, take: 2 });
        return branches.length === 1 ? branches[0].id : null;
    }

    /**
     * Price every line IN CEDIS from the merchant's confirmed cedi price.
     *
     * The size and add-ons a line names change its price as they do in the basket
     * (priceConfiguredGhsLine), by their own cedi figures only.
     *
     * The catalogue scoping is unchanged (the business's own active, available
     * products; global ones, plus the branch's when a location is given). The
     * product's USDC price is not even selected: nothing here could fall back to
     * it or convert it. The resolver (businessPriceService) is the single
     * eligibility authority — confirmed by the business or an admin, current,
     * not future-dated, unambiguous — and a product it does not resolve has no
     * cedi price as far as the till is concerned.
     *
     * All-or-nothing: if any line has no eligible cedi price the call throws
     * GHS_PRICE_UNAVAILABLE naming every such product, so the caller's
     * transaction rolls back with nothing written.
     */
    async _priceItems(tx, businessProfileId, items, locationId) {
        const found = [];
        for (const item of items) {
            const where = { id: item.productId, businessProfileId, isActive: true, isAvailable: true };
            if (locationId) where.OR = [{ locationId: null }, { locationId }];
            else where.locationId = null;
            const product = await tx.businessProduct.findFirst({ where, select: { id: true, ...orderTickets.FOOD_SELECT, stockQty: true, variants: true, modifierGroups: true, sizeStock: true } });
            if (!product) {
                if (!locationId && await tx.businessProduct.findFirst({ where: { id: item.productId, businessProfileId, isActive: true, isAvailable: true, locationId: { not: null } }, select: { id: true } })) {
                    throw new PosOrderError('Choose the branch you are selling at. Nothing was recorded.', POS_BRANCH_REQUIRED_CODE, 422, { productId: item.productId });
                }
                throw posValidation(locationId ? `Invalid, unavailable, or out-of-location product: ${item.productId}` : `Invalid or unavailable global product: ${item.productId}`);
            }
            found.push({ item, product });
        }

        const resolved = await priceService.resolveEffectiveGhsPrices(tx, [...new Set(found.map(({ product }) => product.id))]);

        // r39/P0 — prices enter financial arithmetic AS DECIMAL and the
        // subtotal/line totals are exact decimal sums/products. No Number()
        // conversion, no float multiplication, no rounding: a 2dp price times
        // an integer quantity is exact at 2dp.
        let subtotal = new Prisma.Decimal(0);
        const priced = [];
        const unpriced = new Map();
        const unpricedOptions = new Map();
        for (const { item, product } of found) {
            const row = resolved.get(product.id);
            const unit = row ? new Prisma.Decimal(row.amountExact) : null;
            // A price that is not a positive pesewa amount is not a price the
            // till can charge; the database forbids one, so this is a row that
            // should not exist. It is treated as no price, never rounded.
            if (!unit || !unit.isFinite() || !unit.gt(0) || unit.decimalPlaces() > GHS_DP) {
                unpriced.set(product.id, { productId: product.id, name: product.name });
                continue;
            }
            const line = priceConfiguredGhsLine(product, item.selection, item.quantity, unit);
            if (line.code === POS_OPTIONS_INVALID_CODE) throw new PosOptionsInvalidError(product, line.error);
            if (line.error) {
                unpricedOptions.set(product.id, line.error);
                continue;
            }
            subtotal = subtotal.plus(line.lineTotalGhs);
            priced.push({
                productId: item.productId, quantity: item.quantity, ...(item.note ? { note: item.note } : {}),
                name: line.name, selection: line.selection, size: chosenSize(product, line.selection),
                unitPriceGhs: line.unitPriceGhs, lineTotalGhs: line.lineTotalGhs, trackedStockQty: product.stockQty,
                dish: product.name, options: kitchen.optionWords(line.selection),
                food: orderTickets.isFood(product), station: product.catalogSection?.station || null, locationId: product.locationId || null,
            });
        }
        if (unpriced.size > 0) throw new PosGhsPriceUnavailableError([...unpriced.values()]);
        if (unpricedOptions.size > 0) throw new PosOptionPriceUnavailableError([...unpricedOptions.keys()], `${[...unpricedOptions.values()].join(' ')} Set the price in the product, then sell it.`);
        return { currency: 'GHS', subtotal, items: priced };
    }

    /** Takes the stock and the ingredients. Returns the ingredients: [{ inventoryItemId, quantity }]. */
    async _consumeInventory(tx, businessProfileId, items) {
        for (const item of items) {
            if (item.size != null) {
                if (!await changeSize(tx, { productId: item.productId, size: item.size, units: -item.quantity, onSale: true })) {
                    throw new PosInsufficientStockError(`Insufficient stock for product: ${item.name}`, { productId: item.productId, name: item.name, size: item.size });
                }
            } else if (item.trackedStockQty != null) {
                const result = await tx.businessProduct.updateMany({ where: { id: item.productId, businessProfileId, isActive: true, isAvailable: true, stockQty: { gte: item.quantity } }, data: { stockQty: { decrement: item.quantity } } });
                if (result.count !== 1) throw new PosInsufficientStockError(`Insufficient stock for product: ${item.name}`, { productId: item.productId, name: item.name });
            }
        }
        const recipes = await tx.recipeIngredient.findMany({ where: { productId: { in: items.map((item) => item.productId) } }, select: { productId: true, inventoryItemId: true, quantityRequired: true } });
        if (recipes.length === 0) return [];
        const quantityByProduct = new Map();
        for (const item of items) quantityByProduct.set(item.productId, (quantityByProduct.get(item.productId) || 0) + item.quantity);
        const requiredByInventory = new Map();
        for (const recipe of recipes) {
            const productQty = quantityByProduct.get(recipe.productId) || 0;
            // r39/P0 — recipe deduction arithmetic runs on Prisma.Decimal:
            // the Float column's shortest round-trip string is parsed exactly
            // (0.1 stays 0.1, never 0.10000000000000001) and the per-product
            // requirement is an exact decimal product with an integer count.
            // The ONLY conversion to Number is at the Float currentStock
            // column mutation boundary — the schema itself stores float4, so
            // that boundary is deliberate and documented (classified in the
            // r39 audit: schema-limited, not authority).
            let recipeQty;
            try {
                recipeQty = new Prisma.Decimal(String(Number(recipe.quantityRequired)));
            } catch (e) {
                throw new Error(`Invalid recipe quantity for product: ${recipe.productId}`);
            }
            if (!recipeQty.isFinite() || recipeQty.isNegative()) throw new Error(`Invalid recipe quantity for product: ${recipe.productId}`);
            if (recipeQty.decimalPlaces() > 8) throw new Error(`Invalid recipe quantity for product: ${recipe.productId}`);
            const required = recipeQty.times(productQty);
            requiredByInventory.set(recipe.inventoryItemId, (requiredByInventory.get(recipe.inventoryItemId) || new Prisma.Decimal(0)).plus(required));
        }
        for (const [inventoryItemId, required] of requiredByInventory.entries()) {
            if (required.isZero()) continue;
            const result = await tx.inventoryItem.updateMany({ where: { id: inventoryItemId, businessProfileId, isActive: true, currentStock: { gte: Number(required.toFixed(8)) } }, data: { currentStock: { decrement: Number(required.toFixed(8)) } } });
            if (result.count !== 1) throw new PosInsufficientStockError(`Insufficient ingredient stock: ${inventoryItemId}`, { inventoryItemId });
        }
        return [...requiredByInventory].filter(([, required]) => !required.isZero()).map(([inventoryItemId, required]) => ({ inventoryItemId, quantity: required.toFixed() }));
    }
}

module.exports = {
    PosOrderService,
    POS_SETTLEMENT_CONTRACT,
    POS_SETTLEMENT_METHODS,
    POS_SETTLEMENT_REFUSAL_CODE,
    POS_PAYMENT_METHOD_UNSUPPORTED_CODE,
    POS_VALIDATION_CODE,
    POS_INTERNAL_CODE,
    POS_GHS_PRICE_UNAVAILABLE_CODE,
    POS_OPTION_PRICE_UNAVAILABLE_CODE,
    POS_TIP_UNSUPPORTED_CODE,
    POS_OPTIONS_INVALID_CODE,
    POS_BRANCH_REQUIRED_CODE,
    POS_INSUFFICIENT_CASH_CODE,
    POS_INSUFFICIENT_STOCK_CODE,
    PosOrderError,
    PosOrderValidationError,
    PosSettlementNotEnabledError,
    PosPaymentMethodUnsupportedError,
    PosGhsPriceUnavailableError,
    PosOptionPriceUnavailableError,
    PosTipUnsupportedError,
    PosInsufficientCashError,
    PosInsufficientStockError,
    applyPosErrorResponse,
    isPosOrderError,
    tillOpenedByOwner,
    tillDoor,
};
