'use strict';

// Sold-out (86'd) dishes stay on the public menu with soldOut: true and are
// refused at order time with ITEM_SOLD_OUT; a dish whose section is outside
// its serving window (Africa/Accra "HH:mm") is refused with
// ITEM_OUTSIDE_SERVING_HOURS; each menu section carries availableNow.

const controller = require('../controllers/catalogSectionController');
const {
    accraMinutesNow,
    sectionAvailableNow,
    normalizeWindowValue,
    findOrderRefusal,
} = require('../services/menuAvailabilityService');
const { addCustomerItem } = require('../services/dineInTabMutationService');

const at = (hhmm) => new Date(`2026-12-07T${hhmm}:00Z`); // Accra is UTC+0

function res() {
    return { status: jest.fn().mockReturnThis(), json: jest.fn() };
}

describe('serving window evaluation', () => {
    test('Accra clock', () => {
        expect(accraMinutesNow(at('06:30'))).toBe(6 * 60 + 30);
    });

    test('no window is always serving; a section outside its window is not', () => {
        expect(sectionAvailableNow({ availableFrom: null, availableTo: null }, at('03:00'))).toBe(true);
        expect(sectionAvailableNow({ availableFrom: '06:00', availableTo: '11:00' }, at('07:15'))).toBe(true);
        expect(sectionAvailableNow({ availableFrom: '06:00', availableTo: '11:00' }, at('11:01'))).toBe(false);
        // Across midnight.
        expect(sectionAvailableNow({ availableFrom: '22:00', availableTo: '02:00' }, at('23:30'))).toBe(true);
        expect(sectionAvailableNow({ availableFrom: '22:00', availableTo: '02:00' }, at('12:00'))).toBe(false);
        // Malformed fails closed.
        expect(sectionAvailableNow({ availableFrom: '6am', availableTo: null }, at('12:00'))).toBe(false);
    });

    test('section write values must be HH:mm; blank clears', () => {
        expect(normalizeWindowValue('06:00')).toEqual({ value: '06:00' });
        expect(normalizeWindowValue('')).toEqual({ value: null });
        expect(normalizeWindowValue(null)).toEqual({ value: null });
        expect(normalizeWindowValue(undefined)).toEqual({ value: undefined });
        expect(normalizeWindowValue('25:00').error).toBeTruthy();
        expect(normalizeWindowValue('6:00').error).toBeTruthy();
    });
});

describe('findOrderRefusal', () => {
    const db = (rows) => ({ businessProduct: { findMany: jest.fn(async () => rows) } });

    test('a sold-out dish is refused with ITEM_SOLD_OUT', async () => {
        const prisma = db([{ id: 'p1', isAvailable: false, catalogSection: null }]);
        const refusal = await findOrderRefusal(prisma, { businessProfileId: 'b1', productIds: ['p1'] });
        expect(refusal).toMatchObject({ code: 'ITEM_SOLD_OUT', status: 409, productIds: ['p1'] });
        // Only active products of this business are looked at.
        expect(prisma.businessProduct.findMany).toHaveBeenCalledWith(expect.objectContaining({
            where: { id: { in: ['p1'] }, businessProfileId: 'b1', isActive: true },
        }));
    });

    test('a dish whose section is closed is refused; one with no section is not', async () => {
        const rows = [
            { id: 'breakfast', isAvailable: true, catalogSection: { isActive: true, availableFrom: '06:00', availableTo: '11:00' } },
            { id: 'loose', isAvailable: true, catalogSection: null },
        ];
        const closed = await findOrderRefusal(db(rows), { businessProfileId: 'b1', productIds: ['breakfast', 'loose'], now: at('15:00') });
        expect(closed).toMatchObject({ code: 'ITEM_OUTSIDE_SERVING_HOURS', productIds: ['breakfast'] });
        const open = await findOrderRefusal(db(rows), { businessProfileId: 'b1', productIds: ['breakfast', 'loose'], now: at('08:00') });
        expect(open).toBeNull();
    });

    test('nothing requested, nothing refused', async () => {
        expect(await findOrderRefusal(db([]), { businessProfileId: 'b1', productIds: [] })).toBeNull();
    });
});

describe('public menu', () => {
    test('sold-out dishes (marked off or out of stock) are returned with soldOut: true and sections carry availableNow', async () => {
        jest.useFakeTimers().setSystemTime(at('15:00'));
        try {
            const prisma = {
                businessProfile: { findUnique: jest.fn().mockResolvedValue({ id: 'biz-1', isSuspended: false }) },
                catalogSection: {
                    findMany: jest.fn().mockResolvedValue([
                        { id: 's-breakfast', availableFrom: '06:00', availableTo: '11:00', products: [{ id: 'p1', isAvailable: true }] },
                        { id: 's-mains', availableFrom: null, availableTo: null, products: [
                            { id: 'p2', isAvailable: false },
                            // Tracked stock ran out; the owner keeps it listed.
                            { id: 'p4', isAvailable: true, stockQty: 0, outOfStockDisplay: 'SHOW_SOLD_OUT' },
                            { id: 'p5', isAvailable: true, stockQty: 3, outOfStockDisplay: 'SHOW_SOLD_OUT' },
                        ] },
                    ]),
                },
                businessProduct: { findMany: jest.fn().mockResolvedValue([{ id: 'p3', isAvailable: false }]) },
                businessPrice: { findMany: jest.fn().mockResolvedValue([]) },
            };
            const priceService = require('../services/businessPriceService');
            const spy = jest.spyOn(priceService, 'resolveEffectiveGhsPrices').mockResolvedValue(new Map());
            const r = res();
            await controller.getPublicMenu({ app: { get: () => prisma }, params: { bizId: 'BIZ-1' }, query: {} }, r);
            spy.mockRestore();

            // The availability filter is gone; only deactivated products and
            // out-of-stock products the owner chose to hide stay hidden.
            const { shelfVisibleWhere } = require('../services/productStockDisplay');
            const sectionArgs = prisma.catalogSection.findMany.mock.calls[0][0];
            expect(sectionArgs.include.products.where).toEqual({ isActive: true, AND: [shelfVisibleWhere()] });
            expect(prisma.businessProduct.findMany.mock.calls[0][0].where).not.toHaveProperty('isAvailable');
            expect(prisma.businessProduct.findMany.mock.calls[0][0].where.AND).toEqual([shelfVisibleWhere()]);

            expect(r.status).toHaveBeenCalledWith(200);
            const body = r.json.mock.calls[0][0];
            expect(body.sections[0]).toMatchObject({ id: 's-breakfast', availableNow: false });
            expect(body.sections[0].products[0]).toMatchObject({ id: 'p1', soldOut: false });
            expect(body.sections[1]).toMatchObject({ id: 's-mains', availableNow: true });
            expect(body.sections[1].products[0]).toMatchObject({ id: 'p2', soldOut: true });
            expect(body.sections[1].products[1]).toMatchObject({ id: 'p4', soldOut: true });
            expect(body.sections[1].products[2]).toMatchObject({ id: 'p5', soldOut: false });
            expect(body.uncategorised[0]).toMatchObject({ id: 'p3', soldOut: true });
        } finally {
            jest.useRealTimers();
        }
    });
});

describe('section writes', () => {
    test('createSection refuses an unreadable serving time', async () => {
        const prisma = {
            // A testing business: the only kind an admin may name and change.
            businessProfile: {
                findUnique: jest.fn().mockResolvedValue({ id: 'biz-1', userId: 7, isTesting: true }),
                findFirst: jest.fn().mockResolvedValue({ id: 'biz-1', userId: 7, isTesting: true }),
            },
            user: { findUnique: jest.fn().mockResolvedValue({ id: 1, role: 'ADMIN' }) },
            adminRoleAssignment: { findUnique: jest.fn().mockResolvedValue(null) },
            auditLog: { create: jest.fn().mockResolvedValue({}) },
            catalogSection: { create: jest.fn() },
        };
        const r = res();
        await controller.createSection({
            app: { get: () => prisma },
            method: 'POST',
            headers: {},
            user: { id: 1, role: 'ADMIN' },
            body: { businessProfileId: 'biz-1', name: 'Breakfast', availableFrom: '6am' },
        }, r);
        expect(r.status).toHaveBeenCalledWith(400);
        expect(r.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'INVALID_SERVING_TIME' }));
        expect(prisma.catalogSection.create).not.toHaveBeenCalled();
    });
});

describe('dine-in customer line', () => {
    test('a sold-out dish is refused with a typed 409 before any line is written', async () => {
        const tx = {
            $queryRawUnsafe: jest.fn(async () => [{ id: 'tab-1', businessProfileId: 'biz-1', locationId: null, customerId: 42, status: 'OPEN', currency: null }]),
            businessProduct: {
                findMany: jest.fn(async () => [{ id: 'p1', isAvailable: false, catalogSection: null }]),
                findFirst: jest.fn(),
            },
            dineInTabItem: { create: jest.fn() },
        };
        const prisma = { $transaction: async (fn) => fn(tx) };
        await expect(addCustomerItem(prisma, { tabId: 'tab-1', customerId: 42, productId: 'p1', selection: {}, quantity: 1 }))
            .rejects.toMatchObject({ code: 'ITEM_SOLD_OUT', status: 409 });
        expect(tx.dineInTabItem.create).not.toHaveBeenCalled();
    });
});
