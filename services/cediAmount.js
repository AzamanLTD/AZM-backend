// services/cediAmount.js
// =============================================================================
// A cedi amount typed by an operator: a plain decimal (string or number) with
// at most 2 decimals, not negative (zero only when allowZero), and at most
// `max`. Returns an exact Prisma.Decimal at 2dp, or throws CEDI_AMOUNT_INVALID
// (httpStatus 400) naming `label`. Never converts from another currency.
// =============================================================================
'use strict';

const { Prisma } = require('@prisma/client');

const DEFAULT_MAX = new Prisma.Decimal('10000000');

const parseCediAmount = (value, label = 'The amount', { allowZero = false, max = DEFAULT_MAX } = {}) => {
    const text = typeof value === 'number' && Number.isFinite(value)
        ? String(value)
        : (typeof value === 'string' ? value.trim() : null);
    const fail = (why) => Object.assign(new Error(`${label} ${why}`), { code: 'CEDI_AMOUNT_INVALID', httpStatus: 400 });
    if (!text || !/^\d+(\.\d{1,2})?$/.test(text)) {
        throw fail('must be an amount in cedis with at most 2 decimals, e.g. 120 or 120.50.');
    }
    const d = new Prisma.Decimal(text);
    if (d.lt(0) || (!allowZero && d.eq(0))) throw fail(allowZero ? 'cannot be negative.' : 'must be more than GH₵0.');
    if (d.gt(max)) throw fail(`must be at most GH₵${new Prisma.Decimal(max).toFixed(0)}.`);
    return d.toDecimalPlaces(2);
};

/** True when the body field was sent with a value (not absent, null or empty). */
const isSent = (v) => v !== undefined && v !== null && v !== '';

module.exports = { parseCediAmount, isSent };
