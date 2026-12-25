// services/billNumber.js
// =============================================================================
// The number on every bill a customer is asked to pay (invoices, orders, table
// and room bills) and on every booking and receipt: stays, tables, seats, parts
// of a shared bill.
//
//   AZM-20261224-482719365
//       │        └ eight random digits, then one check digit
//       └ the day it was made (Ghana keeps UTC all year)
//
// Digits only after the prefix, because the customer types it as the payment
// reference, often on a phone with number keys. The check digit catches a digit
// typed wrong and most swaps of two neighbours, so a mistyped reference is
// noticed and never matched to somebody else's bill. The random part keeps a
// shop's number of sales out of its bills.
//
// Numbers made before this (INV-..., ORD-..., RES-..., TRN-...) stay as they are. Till sales keep
// the prefix that marks them (src/lib/tillOrder.js) in front of the same digits.
// =============================================================================
'use strict';

const { createHash, randomInt } = require('crypto');

const BILL_PREFIX = 'AZM-';
const RANDOM_DIGITS = 8;
const TRIES = 5;
const SHAPE = /^(\d{8})(\d{8})(\d)$/;

/** The Luhn digit that completes `digits`. */
const checkDigit = (digits) => {
    let sum = 0;
    for (let i = 0; i < digits.length; i += 1) {
        let n = Number(digits[digits.length - 1 - i]);
        if (i % 2 === 0) {
            n *= 2;
            if (n > 9) n -= 9;
        }
        sum += n;
    }
    return String((10 - (sum % 10)) % 10);
};

const written = (prefix, at, number) => {
    const day = at.toISOString().slice(0, 10).replace(/-/g, '');
    const digits = String(number).padStart(RANDOM_DIGITS, '0');
    return `${prefix}${day}-${digits}${checkDigit(day + digits)}`;
};
const makeNumber = (prefix, now) => written(prefix, now, randomInt(10 ** RANDOM_DIGITS));

/**
 * The number of a bill that keeps none of its own (a table's tab): always the
 * same one for the same row, worked out from its id and the day it was opened.
 */
const billNumberOf = (id, openedAt) => written(
    BILL_PREFIX, new Date(openedAt), Number(BigInt(`0x${createHash('sha256').update(String(id)).digest('hex').slice(0, 24)}`) % BigInt(10 ** RANDOM_DIGITS)),
);

/**
 * A number nobody has yet.
 * @param {(ref: string) => Promise<unknown>} find  the row that has this number,
 *        or nothing. The column is unique too, so two requests in the same
 *        instant can never both keep one.
 */
async function newBillNumber(find, { prefix = BILL_PREFIX, now = new Date() } = {}) {
    for (let i = 0; i < TRIES; i += 1) {
        const ref = makeNumber(prefix, now);
        if (!await find(ref)) return ref;
    }
    throw new Error('Could not make a bill number. Please try again.');
}

const isRealDay = (day) => {
    const iso = `${day.slice(0, 4)}-${day.slice(4, 6)}-${day.slice(6)}`;
    const date = new Date(`${iso}T00:00:00Z`);
    return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === iso;
};

/**
 * The bill number in what somebody typed ("azm 20261224 482719365", or only the
 * digits), or null when it is not one or a digit is wrong.
 */
function readBillNumber(text) {
    if (typeof text !== 'string' || text.length > 64) return null;
    const digits = text.trim().toUpperCase().replace(/^AZM/, '').replace(/[\s-]/g, '');
    const parts = SHAPE.exec(digits);
    if (!parts || !isRealDay(parts[1]) || checkDigit(parts[1] + parts[2]) !== parts[3]) return null;
    return `${BILL_PREFIX}${parts[1]}-${parts[2]}${parts[3]}`;
}

module.exports = { BILL_PREFIX, newBillNumber, billNumberOf, readBillNumber };
