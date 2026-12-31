// services/businessOS/dineInCashCloseService.js
// =============================================================================
// r35/P0 — canonical dine-in CASH CLOSE settlement authority.
//
// Replaces the legacy inline POST /api/business-os/pos/cash-close-tab, which:
//   • looked up idempotencyKey WITHOUT business scope (any business's key
//     returned that business's tab);
//   • read the OPEN tab then closed it with an unguarded update (concurrent
//     closes both succeeded, double-writing the ledger);
//   • wrote the BusinessLedgerEntry OUTSIDE the transaction, swallowing its
//     failure (PAID tab + missing financial record);
//   • accepted client-shaped tip/cash values through blind parseFloat.
//
// Contract (mirrors the canonical PosOrderService settlement boundary):
//   • one transaction covers the idempotency claim, the
//     OPEN -> PAID CAS transition, and the BusinessLedgerEntry;
//   • totals are re-derived from the durable tab items (never the client);
//   • tax comes from every default tax preset of the business, each flat one
//     only in the tab's own currency — the same rule as the till
//     (services/businessOS/saleTax.js), replacing the hardcoded 5%;
//   • a business-scoped idempotency key replays the exact durable result;
//     the same key with a different request fails closed;
//   • a key that belongs to another business is refused, never replayed;
//   • two concurrent different keys against one OPEN tab produce exactly one
//     close — the loser gets an honest conflict;
//   • ledger failure rolls the tab closure back; nothing is swallowed.
// =============================================================================

'use strict';

const crypto = require('crypto');
const { Prisma } = require('@prisma/client');
// r39/P1 — tax authority migrated from the legacy float/6dp invoiceMath to
// the exact-decimal business tax authority: the subtotal enters as a
// Prisma.Decimal and the tax is computed exactly (HALF_UP quantized to 8dp
// per line), matching the Decimal(20,8) storage contract.
const ledger = require('../ledgerService');
const saleTax = require('./saleTax');
const sharedBills = require('../sharedBillService');
const { refuseSecondPayment } = require('../outsidePayments/record');
const { tableLeft } = require('../tableState');
const { isTestingBusiness } = require('../testingBusiness');

const SERIALIZABLE_RETRY_LIMIT = 3;
const SERIALIZABLE_BACKOFF_MS = 10;
const { isTransactionConflict: isSerializableConflict } = require('../../utils/transactionConflict');
const waitForRetry = (attempt) => new Promise((resolve) => setTimeout(resolve, SERIALIZABLE_BACKOFF_MS * (2 ** attempt)));

const fail = (code, message = code) => {
    const err = new Error(message);
    err.code = code;
    return err;
};

// r37/P1 — STRICT EXACT-DECIMAL money parsing on the platform's ONE
// canonical parser (ledger.toExactDecimal — the same authority as every
// other financial path). This deliberately REJECTS what JS Number()
// accepted before:
//   • exponent notation        ('1e3' — the regex has no exponent form)
//   • whitespace padding       (' 5.50 ' — rejected before the canonical
//                              trim, so padded input can never slip through)
//   • >8 decimal places        ('0.123456789' — was silently rounded to 6dp,
//                              losing precision against Decimal(20,8) storage)
//   • NaN / Infinity / negative / oversized values
// The result is a Prisma.Decimal — Decimal(20,8) authority is preserved
// end-to-end through the transaction instead of a lossy JS float.
const parseMoney = (value, field, { required = false } = {}) => {
    if (value === null || value === undefined || value === '') {
        if (required) throw fail('INVALID_INPUT', `${field} is required.`);
        return new Prisma.Decimal(0);
    }
    if (typeof value === 'string' && value !== value.trim()) {
        throw fail('INVALID_INPUT', `${field}: whitespace-padded values are rejected.`);
    }
    let dec;
    try {
        dec = ledger.toExactDecimal(value, field);
    } catch (e) {
        throw fail('INVALID_INPUT',
            `${field} must be a finite non-negative exact decimal (<= 8 decimals, no exponent, no padding).`);
    }
    if (dec.gte(new Prisma.Decimal('1000000000'))) {
        throw fail('INVALID_INPUT', `${field} is unreasonably large.`);
    }
    return dec;
};

// Replay fingerprint over the EXACT 8-decimal canonical forms — tip/cash are
// now Prisma.Decimal, so the fingerprint pins the precise stored value rather
// than a lossy float rounding.
// The requested currency is material: a same-key retry that switches the
// till's currency is a different request, not a replay.
const fingerprintOf = ({ businessProfileId, actorId, tabId, tip, cash, currency = null, expected, roomReview }) =>
    crypto.createHash('sha256').update(JSON.stringify({
        businessProfileId: String(businessProfileId),
        actorId: Number(actorId),
        tabId: String(tabId),
        tip: tip.toFixed(8),
        cash: cash == null ? null : cash.toFixed(8),
        ...(currency ? { currency } : {}),
        ...(roomReview ? { roomReview } : {}),
        ...(expected ? { expectedTotalGhs: expected.toFixed(2) } : {}),
    })).digest('hex');

// Being served, or already brought to the guest.
const CASH_STATUSES = Object.freeze(['OPEN', 'FINALIZED']);

class DineInCashCloseService {
    constructor(prisma) { this.prisma = prisma; }

    // Idempotency replay lookup — keyed by the globally-unique tab column,
    // but authority is business-scoped: another business's key is a refusal,
    // never a replay, and a matching key with a different request fingerprint
    // is a conflict.
    async _findIdempotentClose(businessProfileId, idempotencyKey, fingerprint, client = this.prisma) {
        if (!idempotencyKey) return null;
        const tab = await client.dineInTab.findFirst({ where: { idempotencyKey } });
        if (!tab) return null;
        if (tab.businessProfileId !== businessProfileId) {
            throw fail('IDEMPOTENCY_KEY_FOREIGN', 'Idempotency key already belongs to another business.');
        }
        if (fingerprint) {
            const ledger = await client.businessLedgerEntry.findFirst({
                where: { sourceType: 'DINE_IN_CASH', sourceId: tab.id },
                select: { metadata: true },
            });
            const stored = ledger?.metadata?.dineInCashCloseFingerprint;
            if (stored && stored !== fingerprint) {
                throw fail('IDEMPOTENCY_KEY_CONFLICT', 'Idempotency key already used for a different cash close.');
            }
        }
        return tab;
    }

    // Rebuild the exact durable response for a committed close.
    // r38/P1 — EXACT REPLAY: the replay must reproduce the committed
    // economic result bit-for-bit, including 7th/8th decimals. Change is
    // recomputed on Prisma.Decimal (the stored Decimal(20,8) authority) and
    // serialized EXACTLY like the original response (Number of the 8dp
    // fixed string), so a committed change of 0.00000001 replays as
    // 0.00000001 — never rounded to 0 through 6dp JS math.
    _replayResult(tab) {
        const dec = (v) => (v == null ? new Prisma.Decimal(0) : new Prisma.Decimal(v));
        // A cedi close is in the cedi columns; reading the others answered a
        // total of 0 and the whole of the cash as change.
        const ghs = tab.currency === 'GHS';
        const subtotalDec = dec(ghs ? tab.subtotalGhs : tab.subtotalUsdc);
        const taxTotalDec = dec(ghs ? tab.taxTotalGhs : tab.taxTotalUsdc);
        const tipDec = dec(ghs ? tab.tipGhs : tab.tipUsdc);
        const grandTotalDec = dec(ghs ? tab.grandTotalGhs : tab.grandTotalUsdc);
        const cashDec = tab.cashReceived == null ? null : dec(tab.cashReceived);
        const changeDec = cashDec == null ? new Prisma.Decimal(0) : cashDec.minus(grandTotalDec);
        return {
            tab,
            duplicate: true,
            ...(ghs ? { currency: 'GHS' } : {}),
            subtotal: Number(subtotalDec.toFixed(8)),
            taxTotal: Number(taxTotalDec.toFixed(8)),
            tip: Number(tipDec.toFixed(8)),
            grandTotal: Number(grandTotalDec.toFixed(8)),
            change: Number(changeDec.toFixed(8)),
        };
    }

    // Money for this bill that came, or is said to have come, another way.
    async _assertNothingElsePaid(tx, tab) {
        if (tab.escrowId || tab.invoice?.status === 'PAID') throw fail('TAB_ALREADY_CLOSED', 'This bill is already being paid in Azaman.');
        await sharedBills.assertNoSharedPayments(tx, tab.id);
        if (tx.sharedBill && await sharedBills.paidByShares(tx, tab.id)) {
            throw Object.assign(new Error('Somebody at the table sent proof of paying their part. Check it first.'), { status: 409, code: 'PAID_BY_SHARES' });
        }
        await refuseSecondPayment(tx, 'TABLE', tab.id);
    }

    // `currency` makes the money's currency explicit at the boundary. 'GHS' takes
    // the native cedi path (exact 2dp carriers, no USDC amount anywhere); omitted
    // keeps the legacy untagged-USDC behaviour for callers that have not opted in.
    async closeTab({ businessProfileId, actorId, tabId, cashReceived, tipAmount, idempotencyKey, currency = null, io = null, expectedTotalGhs, roomReview = null }) {
        if (!businessProfileId) throw fail('INVALID_INPUT', 'Business context required.');
        if (!actorId) throw fail('INVALID_INPUT', 'Authentication required.');
        if (!tabId || typeof tabId !== 'string') throw fail('INVALID_INPUT', 'Tab ID required.');
        if (idempotencyKey != null && (typeof idempotencyKey !== 'string' || !idempotencyKey.trim() || idempotencyKey.length > 190)) {
            throw fail('INVALID_INPUT', 'Invalid idempotency key.');
        }
        const key = idempotencyKey ? idempotencyKey.trim() : null;
        const requestedCurrency = currency == null || currency === '' ? null : String(currency).trim().toUpperCase();
        if (requestedCurrency !== null && !['GHS', 'USDC'].includes(requestedCurrency)) {
            throw fail('INVALID_INPUT', 'currency must be GHS or USDC.');
        }
        const tip = parseMoney(tipAmount, 'tipAmount');
        const cash = cashReceived == null || cashReceived === '' ? null : parseMoney(cashReceived, 'cashReceived');

        const expected = expectedTotalGhs === undefined ? null : parseMoney(expectedTotalGhs, 'expectedTotalGhs', { required: true });
        if (expected && (requestedCurrency !== 'GHS' || !expected.gt(0) || expected.dp() > 2 ||
            !cash || cash.dp() > 2 || !key)) {
            throw fail('INVALID_INPUT', 'Review the cedi total and cash received, then try again.');
        }
        const fingerprint = key ? fingerprintOf({ businessProfileId, actorId, tabId, tip, cash, currency: requestedCurrency, expected, roomReview }) : null;

        // Fast-path replay of a committed close (exact durable result).
        const committed = await this._findIdempotentClose(businessProfileId, key, fingerprint);
        if (committed) return this._replayResult(committed);

        for (let attempt = 0; attempt < SERIALIZABLE_RETRY_LIMIT; attempt += 1) {
            try {
                const result = await this.prisma.$transaction(async (tx) => {
                    // Move, checkout and cash review all lock the reservation before the tab.
                    if (roomReview) {
                        const [stay] = await tx.$queryRaw`SELECT "serviceItemId", status FROM "Reservation"
                            WHERE id = ${roomReview.reservationId} AND "businessProfileId" = ${businessProfileId} FOR UPDATE`;
                        if (stay?.status !== 'CHECKED_IN' || stay.serviceItemId !== roomReview.roomId) {
                            throw fail('STAY_CHANGED', 'The guest or room changed. Review the stay again.');
                        }
                    }
                    // The lock a share payment and a proof take too, so cash
                    // and any of those cannot both pay this bill.
                    if (roomReview || typeof tx.$queryRawUnsafe === 'function') await sharedBills.lockTabRow(tx, tabId);

                    // Repeat the lookup after any wait on the desk. An identical
                    // retry must get the original receipt, even if it queued
                    // behind the first writer on this reservation.
                    const txCommitted = await this._findIdempotentClose(businessProfileId, key, fingerprint, tx);
                    if (txCommitted) return this._replayResult(txCommitted);

                    const tab = await tx.dineInTab.findUnique({ where: { id: tabId }, include: { items: true, invoice: true } });
                    if (!tab || tab.businessProfileId !== businessProfileId) {
                        throw fail('TAB_NOT_FOUND', 'Open tab not found.');
                    }
                    if (roomReview) {
                        const ids = new Set(roomReview.itemIds);
                        if (tab.reservationId !== roomReview.reservationId || ids.size !== tab.items.length
                            || tab.items.some((line) => !ids.has(line.id))) {
                            throw fail('BILL_CHANGED', 'The room bill changed. Review the items again.');
                        }
                    }
                    if (!CASH_STATUSES.includes(tab.status)) {
                        throw fail('TAB_ALREADY_CLOSED', ['PAID', 'CLOSED'].includes(tab.status) ? 'This bill is already paid.' : 'This bill is not open.');
                    }
                    // A direct receipt can arrive after the desk preflight. Read it
                    // again in the transaction that would collect the same nights.
                    if (tab.reservationId && tab.status === 'OPEN') {
                        await require('../stayFolioService').assertNightsNotBeingChecked(tx, tab.reservationId);
                    }
                    // A room bill sent to the guest's phone stays with the phone
                    // (services/stayFolioService).
                    if (tab.status === 'FINALIZED' && tab.reservationId) {
                        throw fail('TAB_ALREADY_CLOSED', 'This room bill was already sent. Check its payment status with the front desk before taking cash.');
                    }
                    // A bill that was already brought can still be paid in
                    // notes, unless some of it was paid or is being paid
                    // another way.
                    if (tab.status === 'FINALIZED') await this._assertNothingElsePaid(tx, tab);
                    if (tab.items.length === 0) throw fail('INVALID_INPUT', 'Cannot close an empty tab.');

                    // Totals from durable items only — never client input.
                    // r37: Decimal(20,8) authority end-to-end — no lossy
                    // JS-float rounding anywhere between parse, arithmetic,
                    // storage and the ledger row.
                    // The currency decides WHICH durable line values are summed. A
                    // GHS tab's money is in the cedi columns; summing the USDC
                    // columns there would silently total zero.
                    // The tab's own currency is the authority. The client may
                    // state it (a Ghana till closes in cedis) but never switch
                    // a tab into a currency it was not opened in.
                    if (requestedCurrency !== null && tab.currency != null && requestedCurrency !== tab.currency) {
                        throw fail('CURRENCY_MISMATCH', `This tab is in ${tab.currency}; it cannot be closed in ${requestedCurrency}. Nothing was recorded.`);
                    }
                    const isGhsTab = requestedCurrency === 'GHS' || (requestedCurrency === null && tab.currency === 'GHS');
                    // A GHS close is only as true as its cedi prices. A line with
                    // no exact GHS price would otherwise count as zero and record a
                    // paid sale for the tip alone.
                    if (isGhsTab) {
                        const unpriced = tab.items.filter((item) => item.lineTotalGhs == null && item.unitPriceGhs == null);
                        if (unpriced.length > 0) {
                            throw fail('GHS_PRICE_UNAVAILABLE',
                                `${unpriced.length} item(s) on this tab have no GHS price. Nothing was recorded.`);
                        }
                    }
                    const subtotalDec = tab.items.reduce((sum, item) => {
                        if (isGhsTab) {
                            if (item.lineTotalGhs != null) return sum.plus(new Prisma.Decimal(item.lineTotalGhs));
                            const unit = new Prisma.Decimal(item.unitPriceGhs ?? 0);
                            return sum.plus(unit.times(new Prisma.Decimal(item.quantity ?? 0)));
                        }
                        if (item.lineTotalUsdc != null) return sum.plus(new Prisma.Decimal(item.lineTotalUsdc));
                        return sum.plus(new Prisma.Decimal(item.unitPriceUsdc).times(new Prisma.Decimal(item.quantity ?? 0)));
                    }, new Prisma.Decimal(0));

                    // Tax: every default preset of the business, oldest first,
                    // the same rule as the till (services/businessOS/saleTax.js).
                    // It took only the oldest default. A flat preset stated in
                    // another currency than the tab's (a legacy untagged tab is
                    // USDC) is returned in taxLines as not applied, with the
                    // reason; one with no currency applies in the tab's currency,
                    // as it always did, marked currencyAssumed.
                    // r39/P1 — the Decimal subtotal feeds the exact tax
                    // authority directly; no JS Number round-trip (the old
                    // path computed 6dp float tax and re-parsed it).
                    const saleCurrency = isGhsTab ? 'GHS' : 'USDC';
                    // A bill the guest holds as an invoice is paid at the
                    // invoice's own figures, whatever the tax is set to since.
                    const billed = isGhsTab && tab.invoice?.status === 'SENT' && tab.invoice.currency === 'GHS' && tab.invoice.billTotalGhs != null
                        ? tab.invoice : null;
                    const taxResult = billed
                        ? { taxTotal: new Prisma.Decimal(billed.billTotalGhs).minus(billed.subtotalGhs ?? subtotalDec), lines: [] }
                        : await saleTax.computeDefaultSaleTax(tx, businessProfileId, subtotalDec, saleCurrency);
                    // A cedi tab settles to the pesewa: every derived figure is
                    // quantized to 2dp BEFORE it is stored (each cedi tax line is
                    // already), so the tab, the ledger entry and the receipt can
                    // never disagree by a fraction.
                    const isGhs = isGhsTab;
                    const q = (d) => (isGhs ? new Prisma.Decimal(d).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP) : d);
                    const taxTotalDec = q(taxResult.taxTotal);
                    const subtotalQ = q(subtotalDec);
                    const tipQ = q(tip);
                    const grandTotalDec = q(subtotalQ.plus(taxTotalDec).plus(tipQ));

                    if (expected && !grandTotalDec.eq(expected)) {
                        throw fail('BILL_TOTAL_CHANGED', 'The total changed. Refresh the bill and review the cash again.');
                    }
                    if (cash != null && cash.lt(grandTotalDec)) {
                        throw fail('INSUFFICIENT_CASH', 'Insufficient cash received.');
                    }
                    const changeDec = cash == null ? new Prisma.Decimal(0) : cash.minus(grandTotalDec);

                    // CAS: exactly one transition to PAID can win.
                    const claimed = await tx.dineInTab.updateMany({
                        where: { id: tabId, businessProfileId, status: tab.status },
                        data: isGhs ? {
                            // Native GHS: the cedi figures live in the cedi
                            // columns at 2dp and the USDC columns stay at their
                            // zero defaults. Cedis are never written into a
                            // USDC-named column.
                            status: 'PAID',
                            closedAt: new Date(),
                            currency: 'GHS',
                            subtotalGhs: subtotalQ,
                            taxTotalGhs: taxTotalDec,
                            tipGhs: tipQ,
                            grandTotalGhs: grandTotalDec,
                            paymentMethod: 'CASH',
                            idempotencyKey: key,
                            cashReceived: cash,
                        } : {
                            status: 'PAID',
                            closedAt: new Date(),
                            currency: requestedCurrency === 'USDC' ? 'USDC' : null,
                            subtotalUsdc: subtotalQ,
                            taxTotalUsdc: taxTotalDec,
                            tipUsdc: tipQ,
                            grandTotalUsdc: grandTotalDec,
                            paymentMethod: 'CASH',
                            idempotencyKey: key,
                            cashReceived: cash,
                        },
                    });
                    if (claimed.count !== 1) {
                        // A different-key contender closed the tab first.
                        // Converge on a same-key replay; otherwise conflict.
                        const current = await tx.dineInTab.findUnique({ where: { id: tabId } });
                        if (key && current?.idempotencyKey === key) return this._replayResult(current);
                        throw fail('TAB_ALREADY_CLOSED', 'Tab was closed by another request.');
                    }
                    await tableLeft(tx, tab.tableId);
                    if (tab.invoice?.status === 'SENT') {
                        await tx.businessInvoice.updateMany({
                            where: { id: tab.invoice.id, status: 'SENT', payTxHash: null },
                            data: { status: 'PAID', paidAt: new Date(), paymentMethod: 'CASH', ...(isGhs ? { customerPaidGhs: grandTotalDec } : {}) },
                        });
                    }

                    // Written down in one of Azaman's testing businesses: a test, and marked as one.
                    const testing = typeof tx.businessProfile?.findUnique === 'function' && await isTestingBusiness(tx, businessProfileId);
                    // The financial record commits WITH the closure or not at all.
                    await tx.businessLedgerEntry.create({
                        data: {
                            businessProfileId,
                            type: 'INCOME',
                            category: 'DINE_IN',
                            description: `Dine-in cash close (${tab.id.substring(0, 8)})`,
                            // Native GHS income carries NO USDC amount: `amount`
                            // stays NULL and the cedi figure goes to its own column
                            // at 2dp. Writing the cedi number into `amount` (as the
                            // legacy path did) reported a 100 GHS sale as 100 USDC
                            // of merchant income.
                            currency: isGhs ? 'GHS' : (requestedCurrency === 'USDC' ? 'USDC' : null),
                            amount: isGhs ? null : grandTotalDec,
                            amountGhs: isGhs ? grandTotalDec : null,
                            sourceType: 'DINE_IN_CASH',
                            sourceId: tab.id,
                            metadata: {
                                tabId: tab.id,
                                tip: tip.toFixed(8),
                                subtotal: subtotalDec.toFixed(8),
                                taxTotal: taxTotalDec.toFixed(8),
                                taxLines: saleTax.appliedLinesForLedger(taxResult.lines),
                                ...(taxResult.lines.some((l) => !l.applied) ? { taxLinesNotApplied: saleTax.notAppliedLinesForLedger(taxResult.lines) } : {}),
                                paymentMethod: 'CASH',
                                ...(testing ? { testing: true } : {}),
                                ...(cash != null ? { cashReceived: cash.toFixed(8), cashChange: changeDec.toFixed(8) } : {}),
                                ...(fingerprint ? { dineInCashCloseFingerprint: fingerprint } : {}),
                            },
                        },
                    });

                    const closed = await tx.dineInTab.findUnique({ where: { id: tabId } });
                    return {
                        tab: closed, duplicate: false,
                        currency: isGhs ? 'GHS' : (requestedCurrency === 'USDC' ? 'USDC' : null),
                        subtotal: Number((isGhs ? subtotalQ : subtotalDec).toFixed(isGhs ? 2 : 8)),
                        taxTotal: Number(taxTotalDec.toFixed(8)),
                        tip: Number(tip.toFixed(8)),
                        grandTotal: Number(grandTotalDec.toFixed(8)),
                        change: Number(changeDec.toFixed(8)),
                        // Every default preset, applied or not, as exact strings.
                        taxLines: saleTax.taxLinesForResponse(taxResult.lines, saleCurrency),
                    };
                }, {
                    // A reviewed room has a fixed reservation and tab. Both
                    // rows are locked through commit, just as they are for
                    // posting charges. Use a fresh statement snapshot after
                    // waiting on those locks. A charge can insert a line
                    // without updating either parent, so a snapshot from
                    // before the wait could settle a stale set of items.
                    isolationLevel: roomReview ? 'ReadCommitted' : 'Serializable',
                });
                await require('../ownerActivity').activity(this.prisma, 'dineInTab', tabId);
                // The guest's page is waiting to hear that it is paid.
                if (!result.duplicate && io && result.tab?.customerId != null) {
                    io.to(`user_${result.tab.customerId}`).emit('dine_in_tab_paid', { tabId, invoiceId: result.tab.invoiceId || null, customerPays: null, recordedByShop: true });
                }
                return result;
            } catch (error) {
                // Same-key concurrent duplicate: the winner's unique
                // idempotencyKey commit makes ours replay the durable result.
                if (error?.code === 'P2002' && key) {
                    const replay = await this._findIdempotentClose(businessProfileId, key, fingerprint);
                    if (replay) return this._replayResult(replay);
                }
                if (!isSerializableConflict(error) || attempt === SERIALIZABLE_RETRY_LIMIT - 1) throw error;
                await waitForRetry(attempt);
            }
        }
        throw new Error('Could not close dine-in tab after retries.');
    }
}

module.exports = { DineInCashCloseService };
