'use strict';

// Receipt evidence describes units already counted by the receiving service.
// It never allocates stock or decides whether the goods may be sold.
const record = value => value != null && typeof value === 'object' &&
    [null, Object.prototype].includes(Object.getPrototypeOf(value));
const only = (value, keys) => record(value) && Reflect.ownKeys(value).every(key => keys.includes(key));
const text = value => typeof value === 'string' && value.trim() !== '' &&
    !/[\p{Cc}\p{Cs}\p{Zl}\p{Zp}\u202a-\u202e\u2066-\u2069]/u.test(value);

function calendarDate(value) {
    if (typeof value !== 'string' || !/^(?!0000)\d{4}-\d\d-\d\d$/.test(value)) return false;
    const date = new Date(value + 'T00:00:00Z');
    return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

// Preserve case and internal spaces for the printed receipt. The shop's
// uniqueness key and lookup both use the same case-insensitive spelling.
function serialNumber(value) {
    if (typeof value !== 'string' || /[^\x20-\x7e]/.test(value)) return null;
    const number = value.trim();
    return number && number.length <= 64 ? number : null;
}

function validateReceiptTrace({ trace, locationId, units, sizes }) {
    if (!only(trace, ['locationId', 'batches', 'serialNumbers']) || !text(locationId) || trace.locationId !== locationId) {
        throw new Error('Choose the same branch as the product before recording batches.');
    }
    if (!Number.isSafeInteger(units) || units <= 0) {
        throw new Error('Record batches only for goods that arrived.');
    }
    const result = { locationId };
    if (Object.hasOwn(trace, 'serialNumbers')) {
        const ids = trace.serialNumbers;
        if (!Array.isArray(ids) || ids.length !== units || units > 100) {
            throw new Error('Enter one serial per unit received, up to 100 per line.');
        }
        const numbers = Array.from(ids, serialNumber);
        if (numbers.includes(null) || new Set(numbers.map(n => n.toUpperCase())).size !== units) {
            throw new Error('Use distinct serials of 1 to 64 printable ASCII characters.');
        }
        result.serialNumbers = numbers;
        if (!Object.hasOwn(trace, 'batches')) return result;
    }
    if (!Array.isArray(trace.batches) || trace.batches.length < 1 || trace.batches.length > 100) {
        throw new Error('Enter between 1 and 100 batches for this line.');
    }
    if (sizes !== null && !record(sizes)) throw new Error('Check the sizes received for this line.');
    const left = sizes === null ? null : new Map(Object.entries(sizes));
    if (left) {
        for (const [size, count] of left) {
            if (!text(size) || !Number.isSafeInteger(count) || count < 0) {
                throw new Error('Check the sizes received for this line.');
            }
        }
    }
    const batches = [];
    let remaining = units;
    for (const row of trace.batches) {
        if (!only(row, ['quantity', 'batch', 'bestBefore', 'size'])) {
            throw new Error('Use only quantity, batch code, best-before date and size for each batch.');
        }
        if (!Number.isSafeInteger(row.quantity) || row.quantity < 1 || row.quantity > remaining) {
            throw new Error('Enter whole units for each batch, up to the number received.');
        }
        const item = { quantity: row.quantity };
        if (Object.hasOwn(row, 'batch')) {
            if (!text(row.batch) || [...row.batch.trim()].length > 64) {
                throw new Error('Enter a batch code with 1 to 64 characters.');
            }
            item.batch = row.batch.trim();
        }
        if (Object.hasOwn(row, 'bestBefore')) {
            if (!calendarDate(row.bestBefore)) throw new Error('Enter a real best-before date as YYYY-MM-DD.');
            item.bestBefore = row.bestBefore;
        }
        if (!item.batch && !item.bestBefore) throw new Error('Give each batch a code or best-before date.');
        if (left) {
            if (!left.has(row.size) || row.quantity > left.get(row.size)) {
                throw new Error('Match each batch to the exact size and quantity received.');
            }
            left.set(row.size, left.get(row.size) - row.quantity);
            item.size = row.size;
        } else if (Object.hasOwn(row, 'size')) {
            throw new Error('Leave size off batches for this product.');
        }
        remaining -= row.quantity;
        batches.push(item);
    }
    if (remaining || (left && [...left.values()].some(count => count !== 0))) {
        throw new Error('Make batch quantities add up to all received units, including each size.');
    }
    return { ...result, batches };
}

module.exports = { serialNumber, validateReceiptTrace };
