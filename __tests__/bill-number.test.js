'use strict';

const { newBillNumber, billNumberOf, readBillNumber } = require('../services/billNumber');
const { isTillOrder, TILL_ORDER_REF_PREFIX } = require('../src/lib/tillOrder');

const free = async () => null;

describe('bill numbers', () => {
    test('carry the day and nine digits', async () => {
        const ref = await newBillNumber(free, { now: new Date('2026-12-24T23:59:59Z') });
        expect(ref).toMatch(/^AZM-20261224-\d{9}$/);
        expect(readBillNumber(ref)).toBe(ref);
    });

    test('a number that is taken is never handed out', async () => {
        const taken = [];
        const ref = await newBillNumber(async (candidate) => {
            if (taken.length === 3) return null;
            taken.push(candidate);
            return { id: 'someone-else' };
        });
        expect(taken).toHaveLength(3);
        expect(taken).not.toContain(ref);
    });

    test('says so when no free number is found', async () => {
        await expect(newBillNumber(async () => ({ id: 'x' }))).rejects.toThrow('Could not make a bill number');
    });

    test('a failed lookup is not read as a free number', async () => {
        await expect(newBillNumber(async () => { throw new Error('database away'); })).rejects.toThrow('database away');
    });

    test('is read however it was typed', async () => {
        const ref = await newBillNumber(free);
        const digits = ref.replace(/\D/g, '');
        for (const typed of [ref.toLowerCase(), digits, ` ${digits} `, `azm ${digits.slice(0, 8)} ${digits.slice(8)}`, `AZM${digits}`]) {
            expect(readBillNumber(typed)).toBe(ref);
        }
    });

    test('one wrong digit is noticed, wherever it is', async () => {
        const ref = await newBillNumber(free, { now: new Date('2026-12-24T10:00:00Z') });
        const digits = ref.replace(/\D/g, '');
        for (let i = 0; i < digits.length; i += 1) {
            const wrong = digits.slice(0, i) + ((Number(digits[i]) + 1) % 10) + digits.slice(i + 1);
            expect(readBillNumber(wrong)).toBeNull();
        }
    });

    test('other numbers are not bill numbers', () => {
        for (const text of ['INV-261224-AB12', 'AZM-123456789', 'AZM-20261399-000000000', '', null, undefined, 12, 'A'.repeat(500)]) {
            expect(readBillNumber(text)).toBeNull();
        }
    });

    test('an open tab, which stores no number, always gives the same one', () => {
        const openedAt = new Date('2026-12-24T10:00:00Z');
        const ref = billNumberOf('tab-1', openedAt);
        expect(ref).toMatch(/^AZM-20261224-\d{9}$/);
        expect(readBillNumber(ref)).toBe(ref);
        expect(billNumberOf('tab-1', openedAt.toISOString())).toBe(ref);
        expect(billNumberOf('tab-2', openedAt)).not.toBe(ref);
    });

    test('a till sale keeps the prefix that marks it', async () => {
        const ref = await newBillNumber(free, { prefix: TILL_ORDER_REF_PREFIX });
        expect(ref).toMatch(/^POS-\d{8}-\d{9}$/);
        expect(isTillOrder({ orderRef: ref })).toBe(true);
    });
});
