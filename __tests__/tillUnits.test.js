'use strict';

const { TillUnitError, enabled, requirements, keys, record, release } = require('../services/businessOS/tillUnits');

const complete = { receipts: true, transfers: true, sales: true, exclusive: true };
const scope = { businessProfileId: 'shop', locationId: 'north', orderId: 'sale' };
const unit = { serialKey: 'PRIVATE A', productId: 'book', locationId: 'north' };
const line = { id: 'line', productId: 'book', quantity: 1, size: null, trackedStockQty: 4 };
const sold = { ...unit, active: true };
const scan = { ...line, serialNumbers: [' private a '] };
const undo = { ...scope, serialNumbers: ['private A'], expectedCount: 1, restoredProductIds: ['book'] };

// Exercise the decisions without a database. The PostgreSQL tests separately
// execute the statements under real product locks and concurrent operations.
function database(...answers) {
    const query = jest.fn(async () => {
        if (!answers.length) throw new Error('Unexpected database access');
        return answers.shift();
    });
    return { $queryRaw: query, $executeRaw: jest.fn().mockResolvedValue(1) };
}

describe('numbered Shop items', () => {
    test('scan order, letter case and padding do not change a line', () => {
        const label = 'x'.repeat(64);
        expect(keys({ quantity: 2, serialNumbers: [label, ' ab 12 '] })).toEqual(['AB 12', label.toUpperCase()]);
        expect(keys({ quantity: 2 })).toEqual([]);
    });

    test.each([
        ['missing', null], ['empty', []], ['wrong count', ['A']],
        ['duplicate', [' PRIVATE a ', 'private A']], ['blank', ['A', '   ']],
        ['control', ['A', 'b\n']], ['not text', ['A', 12]], ['too long', ['A', 'x'.repeat(65)]],
        ['sparse', new Array(2)],
    ])('a %s scan is not an ordinary quantity', (_, serialNumbers) => {
        expect(() => keys({ quantity: 2, serialNumbers })).toThrow(TillUnitError);
    });

    test('one line is bounded at 50 and a whole order at 100', async () => {
        const labels = (prefix, n) => Array.from({ length: n }, (_, i) => prefix + i);
        expect(() => keys({ quantity: 51, serialNumbers: labels('a', 51) })).toThrow(TillUnitError);
        const items = ['a', 'b', 'c'].map(id => ({ ...line, id, quantity: 50, serialNumbers: labels(id, 50) }));
        const db = database([complete], [line]);
        await expect(record(db, { ...scope, items })).rejects.toMatchObject({ code: 'INVALID_TILL_SERIALS' });
        expect(db.$executeRaw).not.toHaveBeenCalled();
    });

    test('the same unit cannot occupy two lines', async () => {
        const db = database([complete], [line]);
        const items = [scan, { ...scan, id: 'other', serialNumbers: ['PRIVATE A'] }];
        await expect(record(db, { ...scope, items })).rejects.toMatchObject({ code: 'INVALID_TILL_SERIALS' });
        expect(db.$executeRaw).not.toHaveBeenCalled();
    });

    test('old databases keep ordinary sales, never discard explicit serials', async () => {
        expect(await enabled(database([{}]))).toBe(false);
        expect(await record(database([{}]), { ...scope, items: [line] })).toBe(0);
        await expect(record(database([{}]), { ...scope, items: [scan] }))
            .rejects.toMatchObject({ statusCode: 503, code: 'SERIALS_UNAVAILABLE' });
        await expect(release(database([{}]), { ...undo, serialNumbers: undefined }))
            .rejects.toMatchObject({ statusCode: 503 });
    });

    test.each(['transfers', 'sales', 'exclusive'])('a missing %s capability preserves the scan requirement', async key => {
        const partial = { ...complete, [key]: false };
        expect(await enabled(database([partial]))).toBe(false);
        expect(await requirements(database([partial], [line]), 'shop', ['book'])).toEqual(new Set(['book']));
        await expect(record(database([partial], [line]), { ...scope, items: [line] }))
            .rejects.toMatchObject({ statusCode: 503, code: 'SERIALS_UNAVAILABLE' });
    });

    test('ordinary items still sell, numbered items cannot bypass scans or use an unproven size', async () => {
        expect(await record(database([complete], []), { ...scope, items: [line] })).toBe(0);
        await expect(record(database([complete], [line]), { ...scope, items: [line] }))
            .rejects.toMatchObject({ code: 'SERIALS_REQUIRED' });
        await expect(record(database([complete], [line]), { ...scope, items: [{ ...scan, size: 'S' }] }))
            .rejects.toMatchObject({ code: 'INVALID_TILL_SERIALS' });
    });

    test('impersonation grants no custody authority', async () => {
        await expect(record(database([complete], [line]), { ...scope, items: [scan], impersonating: true }))
            .rejects.toMatchObject({ statusCode: 403 });
        await expect(release(database([complete], [sold]), { ...undo, impersonating: true }))
            .rejects.toMatchObject({ statusCode: 403 });
    });

    test('a received transfer belongs to its new shelf, not the original one', async () => {
        const arrival = { serialKey: unit.serialKey, kind: 'RECEIVE', toProductId: 'book', toLocationId: 'north' };
        const original = { ...unit, productId: 'former', locationId: 'south' };
        const db = database([complete], [line], [line], [original], [arrival], []);
        expect(await record(db, { ...scope, items: [scan] })).toBe(1);
        expect(db.$executeRaw).toHaveBeenCalledTimes(1);
    });

    test('a unit in transit, previously sold or lost in a concurrent claim is refused privately', async () => {
        const common = [[complete], [line], [line], [unit]];
        const conflict = database(...common, [], []);
        conflict.$executeRaw.mockResolvedValueOnce(0);
        for (const db of [database(...common, [{ ...unit, kind: 'DISPATCH', transferId: 'road' }]),
            database(...common, [], [sold]), conflict]) {
            const err = await record(db, { ...scope, items: [scan] }).catch(error => error);
            expect(err).toMatchObject({ code: 'SERIAL_UNAVAILABLE', statusCode: 409 });
            expect(err.message).not.toMatch(/private a/i);
        }
    });

    test('a counted-by-hand product, missing return or wrong shelf leaves the sale active', async () => {
        for (const patch of [{ restoredProductIds: [] }, { serialNumbers: undefined },
            { locationId: 'south' }, { expectedCount: 2 }, { serialNumbers: ['other'] }]) {
            const db = database([complete], [sold], [unit], []);
            await expect(release(db, { ...undo, ...patch })).rejects.toBeInstanceOf(TillUnitError);
            expect(db.$executeRaw).not.toHaveBeenCalled();
        }
    });

    test('undo releases the reviewed unit once, replay never touches a later claim', async () => {
        const db = database([complete], [sold], [unit], []);
        expect(await release(db, undo)).toBe(1);
        expect(db.$executeRaw).toHaveBeenCalledTimes(1);
        const replay = database([complete], [{ ...sold, active: null }]);
        expect(await release(replay, { ...undo, restoredProductIds: [], already: true })).toBe(1);
        expect(replay.$executeRaw).not.toHaveBeenCalled();
        await expect(release(database([complete], [sold]), { ...undo, already: true }))
            .rejects.toMatchObject({ code: 'SERIAL_UNAVAILABLE' });
    });
});
