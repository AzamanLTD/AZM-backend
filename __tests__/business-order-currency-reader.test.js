/**
 * BusinessOrder money representation — the enforcement that travels in code.
 *
 * The database constraints in prisma/sql/ only exist where that SQL has been
 * applied; production's `prisma db push` creates none. These tests therefore
 * cover the layer that protects production, plus a real-Postgres round trip so
 * the reader is proven against actual Prisma Decimals rather than stand-ins.
 */
const c = require('../src/lib/businessOrderCurrency');
const { CODES, parseGhsAmount, readOrderAmount } = c;

describe('parseGhsAmount — exact cedis from the wire', () => {
    test.each([
        ['1500', '1500.00'],
        ['1500.5', '1500.50'],
        ['0', '0.00'],
        ['0.00', '0.00'],
        ['007.5', '7.50'],
        ['  25.00  ', '25.00'],
        ['999999999999.99', '999999999999.99'],
    ])('%p canonicalises to %p', (raw, expected) => {
        expect(parseGhsAmount(raw)).toBe(expected);
    });

    test.each([
        ['25.005', CODES.SUB_PESEWA, 'sub-pesewa must be refused, never rounded'],
        ['-1.00', CODES.NEGATIVE, 'negative'],
        ['1e3', CODES.MALFORMED, 'exponent'],
        ['1,500.00', CODES.MALFORMED, 'thousands separator'],
        ['GHS 25.00', CODES.MALFORMED, 'currency symbol'],
        ['25 .00', CODES.MALFORMED, 'inner space'],
        ['', CODES.MALFORMED, 'empty'],
    ])('refuses %p with %p (%s)', (raw, code) => {
        expect(() => parseGhsAmount(raw)).toThrow(expect.objectContaining({ code }));
    });

    test('a JS number is refused outright, because exactness may already be gone', () => {
        expect(() => parseGhsAmount(25)).toThrow(expect.objectContaining({ code: CODES.NOT_A_STRING }));
        expect(() => parseGhsAmount(0.1 + 0.2)).toThrow(expect.objectContaining({ code: CODES.NOT_A_STRING }));
    });

    test('zero can be forbidden for operations that must move value', () => {
        expect(() => parseGhsAmount('0.00', { allowZero: false }))
            .toThrow(expect.objectContaining({ code: CODES.ZERO }));
    });
});

describe('readOrderAmount — one interpretation, no guessing', () => {
    const dec = (dp, text) => ({ toFixed: () => text, dp });

    test('a legacy untagged row is USDC by history, and says so', () => {
        const r = readOrderAmount({ id: 'o1', currency: null, amountUsdc: dec(8, '3.00000000'), amountGhs: null });
        expect(r).toEqual({ currency: 'USDC', amount: '3.00000000', legacy: true });
    });

    test('a native GHS order reads as exact cedis and never as dollars', () => {
        const r = readOrderAmount({ id: 'o2', currency: 'GHS', amountUsdc: null, amountGhs: dec(2, '25.00') });
        expect(r).toEqual({ currency: 'GHS', amount: '25.00', legacy: false });
    });

    test('a corrupt row carrying both amounts is refused, not resolved by preference', () => {
        expect(() => readOrderAmount({ id: 'o3', currency: 'GHS', amountUsdc: '1', amountGhs: '2' }))
            .toThrow(expect.objectContaining({ code: CODES.CORRUPT }));
        expect(() => readOrderAmount({ id: 'o4', currency: null, amountUsdc: '1', amountGhs: '2' }))
            .toThrow(expect.objectContaining({ code: CODES.CORRUPT }));
    });

    test('a row with no amount is refused: it would vanish from every total', () => {
        expect(() => readOrderAmount({ id: 'o5', currency: null, amountUsdc: null, amountGhs: null }))
            .toThrow(expect.objectContaining({ code: CODES.CORRUPT }));
    });

    test('a currency tag or amount mismatch is refused rather than coerced', () => {
        expect(() => readOrderAmount({ id: 'o6', currency: 'GHS', amountUsdc: '5', amountGhs: null }))
            .toThrow(expect.objectContaining({ code: CODES.CORRUPT }));
        expect(() => readOrderAmount({ id: 'o7', currency: 'USDC', amountUsdc: null, amountGhs: '5.00' }))
            .toThrow(expect.objectContaining({ code: CODES.CORRUPT }));
    });

    test('an unsupported currency is refused', () => {
        expect(() => readOrderAmount({ id: 'o8', currency: 'EUR', amountUsdc: '1', amountGhs: null }))
            .toThrow(expect.objectContaining({ code: CODES.UNKNOWN }));
    });
});

describe('readOrderLineAmount — a line is read in its order\'s currency, never by which column is filled', () => {
    const { Prisma } = require('@prisma/client');
    const { readOrderLineAmount } = c;
    const d = (v) => new Prisma.Decimal(v);
    const ghsOrder = { id: 'o-ghs', currency: 'GHS', amountUsdc: null, amountGhs: d('24.70') };
    const usdcOrder = { id: 'o-usdc', currency: 'USDC', amountUsdc: d('10'), amountGhs: null };
    const legacyOrder = { id: 'o-old', currency: null, amountUsdc: d('10'), amountGhs: null };
    const ghsLine = { id: 'l1', unitPrice: null, lineTotal: null, unitPriceGhs: d('12.35'), lineTotalGhs: d('24.7') };
    const usdcLine = { id: 'l2', unitPrice: d('5'), lineTotal: d('10'), unitPriceGhs: null, lineTotalGhs: null };

    test('a cedi line of a GHS order reads as exact cedis at 2dp', () => {
        expect(readOrderLineAmount(ghsOrder, ghsLine))
            .toEqual({ currency: 'GHS', unitPrice: '12.35', lineTotal: '24.70', legacy: false });
    });

    test('a USDC line reads as USDC at 8dp, and a legacy order\'s line says it is legacy', () => {
        expect(readOrderLineAmount(usdcOrder, usdcLine))
            .toEqual({ currency: 'USDC', unitPrice: '5.00000000', lineTotal: '10.00000000', legacy: false });
        expect(readOrderLineAmount(legacyOrder, usdcLine).legacy).toBe(true);
    });

    test('a line written before the cedi columns existed (no cedi fields at all) still reads as USDC', () => {
        expect(readOrderLineAmount(legacyOrder, { id: 'l-old', unitPrice: d('5'), lineTotal: d('10') }))
            .toEqual({ currency: 'USDC', unitPrice: '5.00000000', lineTotal: '10.00000000', legacy: true });
    });

    test('a line whose money disagrees with its order is refused, not reinterpreted', () => {
        // A USDC-shaped line on a GHS order: reading it as cedis would relabel
        // dollars, and reading it as dollars would contradict the order.
        expect(() => readOrderLineAmount(ghsOrder, usdcLine)).toThrow(expect.objectContaining({ code: CODES.CORRUPT }));
        // A cedi-shaped line on a USDC or legacy order.
        expect(() => readOrderLineAmount(usdcOrder, ghsLine)).toThrow(expect.objectContaining({ code: CODES.CORRUPT }));
        expect(() => readOrderLineAmount(legacyOrder, ghsLine)).toThrow(expect.objectContaining({ code: CODES.CORRUPT }));
    });

    test('a line carrying both pairs, or half of one, is refused', () => {
        const both = { id: 'l3', unitPrice: d('12.35'), lineTotal: d('24.7'), unitPriceGhs: d('12.35'), lineTotalGhs: d('24.7') };
        expect(() => readOrderLineAmount(ghsOrder, both)).toThrow(expect.objectContaining({ code: CODES.CORRUPT }));
        expect(() => readOrderLineAmount(usdcOrder, both)).toThrow(expect.objectContaining({ code: CODES.CORRUPT }));
        expect(() => readOrderLineAmount(ghsOrder, { id: 'l4', unitPriceGhs: d('12.35'), lineTotalGhs: null }))
            .toThrow(expect.objectContaining({ code: CODES.CORRUPT }));
        expect(() => readOrderLineAmount(usdcOrder, { id: 'l5', unitPrice: d('5'), lineTotal: null }))
            .toThrow(expect.objectContaining({ code: CODES.CORRUPT }));
    });

    test('a missing line, or a line of an unreadable order, is refused', () => {
        expect(() => readOrderLineAmount(ghsOrder, null)).toThrow(expect.objectContaining({ code: CODES.CORRUPT }));
        expect(() => readOrderLineAmount({ id: 'bad', currency: 'GHS', amountUsdc: d('1'), amountGhs: d('1') }, ghsLine))
            .toThrow(expect.objectContaining({ code: CODES.CORRUPT }));
    });
});

describe('readOrderCash — cash tendered and change are in the order\'s currency', () => {
    const { Prisma } = require('@prisma/client');
    const { readOrderCash } = c;
    const d = (v) => new Prisma.Decimal(v);

    test('on a GHS order they are cedis, exact to the pesewa', () => {
        const order = { id: 'o1', currency: 'GHS', amountUsdc: null, amountGhs: d('14.55'), cashReceived: d('20'), cashChange: d('5.45') };
        expect(readOrderCash(order)).toEqual({ currency: 'GHS', cashReceived: '20.00', cashChange: '5.45', legacy: false });
    });

    test('on a legacy order they keep their historical USDC meaning', () => {
        const order = { id: 'o2', currency: null, amountUsdc: d('102.5'), amountGhs: null, cashReceived: d('200'), cashChange: d('97.5') };
        expect(readOrderCash(order)).toEqual({ currency: 'USDC', cashReceived: '200.00000000', cashChange: '97.50000000', legacy: true });
    });

    test('zero change is zero, and nothing recorded stays nothing', () => {
        const exact = { id: 'o3', currency: 'GHS', amountUsdc: null, amountGhs: d('12.35'), cashReceived: d('12.35'), cashChange: d('0') };
        expect(readOrderCash(exact).cashChange).toBe('0.00');
        const none = { id: 'o4', currency: 'GHS', amountUsdc: null, amountGhs: d('12.35'), cashReceived: null, cashChange: null };
        expect(readOrderCash(none)).toEqual({ currency: 'GHS', cashReceived: null, cashChange: null, legacy: false });
    });
});

// ── Real PostgreSQL round trip ───────────────────────────────────────────────
const hasDb = !!process.env.TEST_DATABASE_URL;
const describeDb = hasDb ? describe : describe.skip;
if (!hasDb) console.warn('[order-currency] TEST_DATABASE_URL not set — DB round trip skipped.');

describeDb('readOrderAmount against real Prisma Decimals', () => {
    let prisma; let userId; let profileId;
    const uniq = () => `${Date.now()}${Math.floor(Math.random() * 1e6)}`;

    beforeAll(async () => {
        process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
        const { PrismaClient } = require('@prisma/client');
        prisma = new PrismaClient();
        const u = uniq();
        const user = await prisma.user.create({
            data: { username: `oc_${u}`, email: `oc_${u}@test.local`, password: 'x' },
        });
        userId = user.id;
        const profile = await prisma.businessProfile.create({
            data: { userId, bizId: `BIZ${u.slice(-8)}`, businessName: 'Currency Test' },
        });
        profileId = profile.id;
    }, 30000);

    afterAll(async () => {
        if (prisma) {
            await prisma.businessOrder.deleteMany({ where: { businessProfileId: profileId } }).catch(() => {});
            await prisma.$disconnect();
        }
    });

    const make = (over) => prisma.businessOrder.create({
        data: {
            businessProfileId: profileId,
            customerId: userId,
            orderRef: `REF${uniq()}`,
            title: 't',
            ...over,
        },
    });

    test('a stored GHS order reads back as exact cedis at 2dp', async () => {
        const row = await make({ currency: 'GHS', amountGhs: '25.00', amountUsdc: null });
        const r = readOrderAmount(row);
        expect(r).toEqual({ currency: 'GHS', amount: '25.00', legacy: false });
        expect(r.amount).toBe('25.00');
    });

    test('a legacy row created without a currency reads as USDC and is marked legacy', async () => {
        const row = await make({ amountUsdc: '3.00000000' });
        const r = readOrderAmount(row);
        expect(r.currency).toBe('USDC');
        expect(r.legacy).toBe(true);
        expect(r.amount).toBe('3.00000000');
    });

    test('the two representations never collapse into one number', async () => {
        const ghs = readOrderAmount(await make({ currency: 'GHS', amountGhs: '25.00', amountUsdc: null }));
        const usdc = readOrderAmount(await make({ currency: 'USDC', amountUsdc: '25.00000000', amountGhs: null }));
        expect(ghs.amount).toBe('25.00');
        expect(usdc.amount).toBe('25.00000000');
        expect(ghs.currency).not.toBe(usdc.currency);
    });
});
