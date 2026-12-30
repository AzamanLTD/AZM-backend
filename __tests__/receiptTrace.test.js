'use strict';

const { validateReceiptTrace } = require('../services/businessOS/receiptTrace');

const valid = { quantity: 1, batch: 'Lot A' };
const review = (batches, overrides = {}) => validateReceiptTrace({
    trace: { locationId: 'west', batches }, locationId: 'west', units: 1, sizes: null, ...overrides,
});

describe('Purchase receipt evidence', () => {
    it('keeps case, internal spaces and leading zeroes on a full line of individually marked units', () => {
        const serialNumbers = Array.from({ length: 100 }, (_, i) => '  00 ab-' + i + '  ');
        const result = review([], { trace: { locationId: 'west', serialNumbers }, units: 100 });
        expect(result).toEqual({ locationId: 'west', serialNumbers: serialNumbers.map(s => s.trim()) });
    });

    it.each([null, 'X', [], [''], ['  '], [42], ['A\nB'], ['X\t'], ['\u202eA'], ['A'.repeat(65)],
        ['\u00e9'], [null], [['x']], ['xyz', ' XYZ '], Array.from({ length: 101 }, (_, i) => String(i)),
    ].map(ids => [ids]))('invalid serials never become a partial receipt: %p', serialNumbers => {
        expect(() => review([], {
            trace: { locationId: 'west', serialNumbers },
            units: Array.isArray(serialNumbers) ? serialNumbers.length || 1 : 1,
        })).toThrow();
    });

    it('keeps the order, past dates and exact labels without changing the received quantities', () => {
        const sizes = Object.freeze({ S: 3, 'M regular': 4, L: 0 });
        const rows = Object.freeze([
            Object.freeze({ quantity: 2, batch: '  0005  ', size: 'S' }),
            Object.freeze({ quantity: 4, bestBefore: '2000-02-29', size: 'M regular' }),
            Object.freeze({ quantity: 1, batch: '0005', bestBefore: '2024-01-31', size: 'S' }),
        ]);
        const result = review(rows, { sizes, units: 7 });
        expect(result).toStrictEqual({ locationId: 'west', batches: [{ ...rows[0], batch: '0005' }, rows[1], rows[2]] });
        expect(result.batches[1]).not.toBe(rows[1]);
    });

    it('accepts 100 splits and a 64-character code, without inventing a date or size', () => {
        const rows = Array(100).fill({ ...valid, batch: 'b'.repeat(64) });
        expect(review(rows, { units: 100 })).toStrictEqual({ locationId: 'west', batches: rows });
    });

    it.each([null, undefined, '', ' ', 'east'])('rejects a shared or mismatched product location %p', locationId => {
        expect(() => review([valid], { locationId })).toThrow(/branch/);
    });

    it.each([null, [], 42, { locationId: 'west', batches: [valid], price: 2 },
        { locationId: 'west', batches: {} }, { locationId: 'west', batches: [] },
        { locationId: 'west', batches: Array(101).fill(valid) },
    ])('rejects missing or malformed evidence %p', trace => {
        expect(() => review([], { trace, units: 101 })).toThrow();
    });

    it.each([null, {}, [], { quantity: 1 }, { ...valid, price: 9 }, { ...valid, size: null },
        { ...valid, size: 'M' }, { ...valid, batch: null }, { ...valid, batch: ' \t' },
        { ...valid, batch: 'abc\0' }, { ...valid, batch: 'a\u202eb' }, { ...valid, batch: 'A'.repeat(65) },
        { ...valid, bestBefore: null }, Object.create(valid),
    ])('rejects incomplete or unrelated data on split %p', split => {
        expect(() => review([split])).toThrow();
    });

    it.each(['0000-01-01', '1900-02-29', '2026-02-29', '2026-04-31', '2026-1-01', '2026-13-31',
        '2026-01-00', '2026-01-01T00:00:00Z', ' 2026-01-01', 20260101,
    ])('rejects a date that is invalid or ambiguous %p', bestBefore => {
        expect(() => review([{ ...valid, bestBefore }])).toThrow(/date/);
    });

    it.each(['1', 0, -1, 1.25, null, true, NaN, Infinity, 2 ** 53])('rejects invalid physical counts %p', quantity => {
        expect(() => review([{ ...valid, quantity }])).toThrow(/units/);
        expect(() => review([valid], { units: quantity })).toThrow(/arrived/);
    });

    it('requires the full physical count even for items ordered in packs', () => {
        expect(() => review([valid], { units: 12 })).toThrow(/all received/);
        expect(() => review([valid, valid])).toThrow(/whole units/);
        expect(() => review(Array(1))).toThrow();
    });

    it.each([undefined, 's', 'S ', 'M', 'constructor', '__proto__'])('matches exact received size %p', size => {
        expect(() => review([{ ...valid, size }], { sizes: { S: 1 } })).toThrow(/size/);
    });

    it('rejects compensating size differences even if all pieces are accounted for', () => {
        const row = { ...valid, size: 'S' };
        expect(() => review([row, row], { sizes: { S: 1, M: 1 }, units: 2 })).toThrow(/size/);
        expect(() => review([row], { sizes: { S: 1, M: 1 } })).toThrow(/size/);
    });

    it.each([{}, { S: '1' }, { S: -1 }, { S: NaN }, 7, undefined])('rejects invalid received sizes %p', sizes => {
        expect(() => review([{ ...valid, size: 'S' }], { sizes })).toThrow(/size/);
    });
});
