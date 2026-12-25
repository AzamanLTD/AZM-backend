/**
 * services/cediEntry.js: cedis a merchant types. Pay is kept in cedis exactly
 * as typed, beside the older USDC column; repeat entries in USDC only.
 */
const { takeCedis, PAY_FIELDS, REPEAT_ENTRY_FIELDS } = require('../services/cediEntry');

const settings = (over = {}) => ({
    globalSettings: { findUnique: jest.fn(async () => ({ liveRetailRate: '15.5', lastRateSync: new Date(), ...over })) },
});

describe('takeCedis', () => {
    it('keeps pay in cedis, with the exact 8dp USDC value beside it, and says which cedis it took', async () => {
        const { body, entered } = await takeCedis(settings(), { title: 'Cook', salaryGhs: '2000' }, PAY_FIELDS);
        expect(body).toEqual({ title: 'Cook', salaryAmountGhs: '2000.00', salaryAmount: '129.03225806' });
        expect(entered).toEqual({ salaryGhs: '2000.00' });
        // Read back at the same rate it is the figure that was typed.
        expect((Number(body.salaryAmount) * 15.5).toFixed(2)).toBe('2000.00');
    });

    it.each([
        ['no rate', { liveRetailRate: null }],
        ['a zero rate', { liveRetailRate: '0' }],
        ['a rate older than a day', { lastRateSync: new Date(Date.now() - 25 * 3600 * 1000) }],
        ['a rate never synced', { lastRateSync: null }],
    ])('refuses with %s instead of guessing', async (_, over) => {
        await expect(takeCedis(settings(over), { amountGhs: '50' }, REPEAT_ENTRY_FIELDS))
            .rejects.toMatchObject({ statusCode: 503, code: 'RATE_UNAVAILABLE' });
        // Pay is kept in cedis, so it needs no rate: only the USDC beside it is missing.
        expect((await takeCedis(settings(over), { salaryGhs: '50' }, PAY_FIELDS)).body).toEqual({ salaryAmountGhs: '50.00', salaryAmount: null });
    });

    it('never takes the kept column from a body', async () => {
        expect((await takeCedis(settings(), { title: 'Cook', salaryAmountGhs: '9999' }, PAY_FIELDS)).body).toEqual({ title: 'Cook' });
    });

    it.each(['-1', '1.234', '1e3', 'abc', true, '10000001'])('refuses %p', async (value) => {
        await expect(takeCedis(settings(), { salaryGhs: value }, PAY_FIELDS))
            .rejects.toMatchObject({ statusCode: 400, code: 'CEDI_AMOUNT_INVALID' });
    });

    it('refuses the same figure in two currencies', async () => {
        await expect(takeCedis(settings(), { salaryGhs: '20', salaryAmount: '2' }, PAY_FIELDS))
            .rejects.toMatchObject({ statusCode: 400, code: 'TWO_CURRENCIES' });
    });

    it('clears, takes zero pay and leaves other bodies alone without reading a rate', async () => {
        const db = settings();
        expect(await takeCedis(db, { salaryGhs: null, hourlyRateGhs: '0' }, PAY_FIELDS))
            .toEqual({ body: { salaryAmount: null, salaryAmountGhs: null, hourlyRate: '0', hourlyRateGhs: '0.00' }, entered: { salaryGhs: null, hourlyRateGhs: '0.00' } });
        expect(await takeCedis(db, { amount: '5' }, REPEAT_ENTRY_FIELDS)).toEqual({ body: { amount: '5' }, entered: {} });
        expect(db.globalSettings.findUnique).not.toHaveBeenCalled();
    });
});
