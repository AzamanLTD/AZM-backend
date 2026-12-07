// utils/withdrawalNoticeAmount.js
// =============================================================================
// The figure a customer notice may show for a withdrawal.
//
// A Withdrawal row's `amount` is a USDC figure. A native-GHS payout keeps a
// zero-valued USDC mirror there and its real money in `amountGhs`, so a notice
// built from `amount` told the customer "Your withdrawal of 0 was rejected".
//
// This picks the true figure for the payout kind:
//   - native GHS: the GHS amount the reversal refunded, else `amountGhs`.
//     The USDC mirror is never used for these rows.
//   - everything else: the USDC amount refunded, else `amount`.
// Only a positive, finite figure is returned. Anything else returns null and
// the caller words the notice without a figure — a notice never shows 0.
// =============================================================================
'use strict';

const { Prisma } = require('@prisma/client');

function _positiveDecimal(value) {
    if (value === null || value === undefined || value === '') return null;
    try {
        const d = new Prisma.Decimal(typeof value === 'object' ? value.toString() : value);
        return d.isFinite() && d.gt(0) ? d : null;
    } catch (_) {
        return null;
    }
}

// Two decimal places where that is exact; otherwise every significant digit,
// so a small amount is never rounded to a misleading 0.00.
function _format(d) {
    const two = d.toDecimalPlaces(2);
    return two.eq(d) ? d.toFixed(2) : d.toFixed();
}

function isNativeGhsWithdrawal(withdrawal, refundedCurrency) {
    return String(withdrawal?.settlementCurrency || '') === 'GHS_NATIVE'
        || String(refundedCurrency || '') === 'GHS';
}

/**
 * @returns {string|null} e.g. "GHS 80.00" or "20.00 USDC"; null when no
 *   positive amount is known.
 */
function withdrawalNoticeFigure(withdrawal, { refundedAmount, refundedCurrency } = {}) {
    if (isNativeGhsWithdrawal(withdrawal, refundedCurrency)) {
        const refundedGhs = String(refundedCurrency || '') === 'GHS' ? _positiveDecimal(refundedAmount) : null;
        const ghs = refundedGhs || _positiveDecimal(withdrawal?.amountGhs);
        return ghs ? `GHS ${_format(ghs)}` : null;
    }
    const usdc = _positiveDecimal(refundedAmount) || _positiveDecimal(withdrawal?.amount);
    return usdc ? `${_format(usdc)} USDC` : null;
}

module.exports = { withdrawalNoticeFigure, isNativeGhsWithdrawal };
