// __tests__/merchant-cedi-text.test.js
// Money in merchant notifications is cedis only: a cedi record's own amount,
// else "≈ GH₵ x" at a fresh server rate, else no amount. Never USDC, never $.
'use strict';

const { Prisma } = require('@prisma/client');
const { cediText, cediTextFor, fmtGhs, partsOf, usableRate, RATE_MAX_AGE_MS } = require('../services/merchantCediText');
const { notifyOrderEvent, notifyDineInEvent } = require('../services/bizNotificationService');

const NOW = Date.parse('2026-12-07T12:00:00Z');
const fresh = { liveRetailRate: new Prisma.Decimal('12.5'), lastRateSync: new Date(NOW - 60_000) };
const NO_USDC = /USDC|\$\d/;

describe('merchantCediText', () => {
    test('formats cedis with the cedi sign', () => {
        expect(fmtGhs(1234)).toBe('GH₵ 1,234.00');
        expect(fmtGhs(new Prisma.Decimal('15.5'))).toBe('GH₵ 15.50');
        expect(fmtGhs(null)).toBeNull();
    });

    test('real cedis win; USDC is converted and marked ≈; no rate is no amount', () => {
        expect(cediText({ ghs: '40.00' }, null)).toBe('GH₵ 40.00');
        expect(cediText({ usdc: 10 }, 12.5)).toBe('≈ GH₵ 125.00');
        expect(cediText({ usdc: 10 }, null)).toBeNull();
        expect(cediText({}, 12.5)).toBeNull();
    });

    test('uses the rate only while the last sync is under a day old', () => {
        expect(usableRate(fresh, NOW)).toBe(12.5);
        expect(usableRate({ ...fresh, lastRateSync: new Date(NOW - RATE_MAX_AGE_MS - 1) }, NOW)).toBeNull();
        expect(usableRate({ ...fresh, lastRateSync: null }, NOW)).toBeNull();
        expect(usableRate({ ...fresh, liveRetailRate: 0 }, NOW)).toBeNull();
        expect(usableRate(null, NOW)).toBeNull();
    });

    test('reads the rate only when the figure is not already cedis', async () => {
        const prisma = { globalSettings: { findUnique: jest.fn(async () => fresh) } };
        expect(await cediTextFor(prisma, { ghs: 9 }, NOW)).toBe('GH₵ 9.00');
        expect(prisma.globalSettings.findUnique).not.toHaveBeenCalled();
        expect(await cediTextFor(prisma, { usdc: 2 }, NOW)).toBe('≈ GH₵ 25.00');
        const failing = { globalSettings: { findUnique: jest.fn(async () => { throw new Error('down'); }) } };
        expect(await cediTextFor(failing, { usdc: 2 }, NOW)).toBeNull();
    });

    test('partsOf picks the record\'s own currency', () => {
        const f = { ghs: 'amountGhs', usdc: 'amountUsdc' };
        expect(partsOf({ currency: 'GHS', amountGhs: '5.00', amountUsdc: null }, f)).toEqual({ ghs: '5.00' });
        expect(partsOf({ currency: null, amountUsdc: 3 }, f)).toEqual({ usdc: 3 });
    });
});

function orderPrisma(order, settings = { liveRetailRate: 12.5, lastRateSync: new Date() }) {
    const created = [];
    return {
        created,
        prisma: {
            businessOrder: { findFirst: jest.fn(async () => order) },
            globalSettings: { findUnique: jest.fn(async () => settings) },
            businessNotification: { create: jest.fn(async ({ data }) => { created.push(data); return { id: 'n1', createdAt: new Date(), ...data }; }) },
        },
    };
}

const baseOrder = { id: 'o1', businessProfileId: 'b1', productId: null, ticketId: null, title: 'Jollof', orderRef: 'AZ-1', businessProfile: { userId: 'u1' } };

describe('order notifications are in cedis', () => {
    test('a cedi order states its own cedis', async () => {
        const { prisma, created } = orderPrisma({ ...baseOrder, currency: 'GHS', amountGhs: '45.00', amountUsdc: null });
        await notifyOrderEvent(prisma, { escrowId: 'e1', type: 'NEW_ORDER' });
        expect(created[0].body).toContain('GH₵ 45.00');
        expect(created[0].body).not.toContain('≈');
        expect(created[0].body).not.toMatch(NO_USDC);
    });

    test('a USDC order states ≈ cedis at the current rate', async () => {
        const { prisma, created } = orderPrisma({ ...baseOrder, currency: null, amountGhs: null, amountUsdc: 4 });
        await notifyOrderEvent(prisma, { escrowId: 'e1', type: 'ORDER_FUNDED' });
        await notifyOrderEvent(prisma, { escrowId: 'e1', type: 'ORDER_SETTLED' });
        expect(created[0].body).toContain('≈ GH₵ 50.00');
        expect(created[1].body).toContain('≈ GH₵ 50.00');
        for (const c of created) expect(`${c.title} ${c.body}`).not.toMatch(NO_USDC);
    });

    test('with no usable rate the notification has no amount', async () => {
        const { prisma, created } = orderPrisma({ ...baseOrder, currency: null, amountUsdc: 4 }, { liveRetailRate: 12.5, lastRateSync: null });
        await notifyOrderEvent(prisma, { escrowId: 'e1', type: 'NEW_ORDER' });
        expect(created[0].body).toBe('New order "Jollof".');
    });
});

describe('dine-in notifications are in cedis', () => {
    const prismaFor = (tab) => {
        const created = [];
        return {
            created,
            prisma: {
                dineInTab: { findUnique: jest.fn(async () => tab) },
                businessProfile: { findUnique: jest.fn(async () => ({ id: 'b1', userId: 'u1' })) },
                globalSettings: { findUnique: jest.fn(async () => ({ liveRetailRate: 10, lastRateSync: new Date() })) },
                businessNotification: { create: jest.fn(async ({ data }) => { created.push(data); return { id: 'n1', ...data }; }) },
            },
        };
    };

    test('a cedi tab states its own grand total', async () => {
        const { prisma, created } = prismaFor({ businessProfileId: 'b1', currency: 'GHS', grandTotalGhs: '88.00' });
        await notifyDineInEvent(prisma, { businessProfileId: 'b1', tabId: 'tab-12345678', type: 'DINE_IN_TAB_FINALIZED', totalAmount: 0 });
        expect(created[0].body).toBe('Tab 12345678 is awaiting customer payment · GH₵ 88.00.');
    });

    test('a USDC tab states ≈ cedis', async () => {
        const { prisma, created } = prismaFor({ businessProfileId: 'b1', currency: null, grandTotalGhs: null });
        await notifyDineInEvent(prisma, { businessProfileId: 'b1', tabId: 'tab-12345678', type: 'DINE_IN_TAB_FINALIZED', totalAmount: 3 });
        expect(created[0].body).toBe('Tab 12345678 is awaiting customer payment · ≈ GH₵ 30.00.');
        expect(created[0].body).not.toMatch(NO_USDC);
    });
});
