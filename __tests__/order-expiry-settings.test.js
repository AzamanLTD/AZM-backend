const svc = require('../services/orderExpirySettingsService');

const prismaWith = (rows = []) => ({
    orderExpirySetting: {
        findMany: jest.fn(async ({ where }) => rows.filter((r) => r.windowKey === where.windowKey && where.scopeKey.in.includes(r.scopeKey))),
        upsert: jest.fn(async (args) => args),
    },
});

describe('order expiry settings', () => {
    test('falls back to the documented code default when no row exists', async () => {
        expect(await svc.resolveMinutes(prismaWith(), 'eat.payNowMinutes', 'biz1')).toBe(15);
        expect(await svc.resolveMinutes(prismaWith(), 'ride.seatHoldMinutes')).toBe(8);
    });

    test('business override wins over the platform row', async () => {
        const p = prismaWith([
            { windowKey: 'eat.payNowMinutes', scopeKey: 'PLATFORM', minutes: 20 },
            { windowKey: 'eat.payNowMinutes', scopeKey: 'biz1', minutes: 10 },
        ]);
        expect(await svc.resolveMinutes(p, 'eat.payNowMinutes', 'biz1')).toBe(10);
        expect(await svc.resolveMinutes(p, 'eat.payNowMinutes', 'biz2')).toBe(20);
    });

    test('a stored value outside the bounds is clamped, never trusted', async () => {
        const p = prismaWith([{ windowKey: 'eat.payNowMinutes', scopeKey: 'PLATFORM', minutes: 100000 }]);
        expect(await svc.resolveMinutes(p, 'eat.payNowMinutes')).toBe(60);
        const q = prismaWith([{ windowKey: 'eat.payNowMinutes', scopeKey: 'PLATFORM', minutes: 0 }]);
        expect(await svc.resolveMinutes(q, 'eat.payNowMinutes')).toBe(5);
    });

    test('an unreadable settings table uses the code default', async () => {
        const p = { orderExpirySetting: { findMany: jest.fn(async () => { throw new Error('relation does not exist'); }) } };
        expect(await svc.resolveMinutes(p, 'stay.unpaidHoldMinutes')).toBe(20);
    });

    test('setWindow refuses out of bounds, fractional and unknown values', async () => {
        const p = prismaWith();
        await expect(svc.setWindow(p, { key: 'eat.payNowMinutes', minutes: 4 })).rejects.toMatchObject({ code: 'OUT_OF_BOUNDS' });
        await expect(svc.setWindow(p, { key: 'eat.payNowMinutes', minutes: 61 })).rejects.toMatchObject({ code: 'OUT_OF_BOUNDS' });
        await expect(svc.setWindow(p, { key: 'eat.payNowMinutes', minutes: 7.5 })).rejects.toMatchObject({ code: 'NOT_WHOLE_MINUTES' });
        await expect(svc.setWindow(p, { key: 'nope', minutes: 10 })).rejects.toMatchObject({ code: 'UNKNOWN_WINDOW' });
        expect(p.orderExpirySetting.upsert).not.toHaveBeenCalled();
    });

    test('setWindow writes a platform row or a business row', async () => {
        const p = prismaWith();
        await svc.setWindow(p, { key: 'shop.payNowMinutes', minutes: 30 });
        await svc.setWindow(p, { key: 'shop.payNowMinutes', minutes: 60, businessProfileId: 'biz1' });
        expect(p.orderExpirySetting.upsert.mock.calls[0][0].create.scopeKey).toBe('PLATFORM');
        expect(p.orderExpirySetting.upsert.mock.calls[1][0].create.scopeKey).toBe('biz1');
    });

    test('every default sits inside its own bounds', () => {
        for (const k of svc.WINDOW_KEYS) {
            const w = svc.WINDOWS[k];
            expect(w.default).toBeGreaterThanOrEqual(w.min);
            expect(w.default).toBeLessThanOrEqual(w.max);
        }
    });

    test('food businesses use the Eat window, others the Shop window', () => {
        expect(svc.payNowKeyForCategory('FOOD_BEVERAGE')).toBe('eat.payNowMinutes');
        expect(svc.payNowKeyForCategory('FUEL')).toBe('fuel.pumpRequestMinutes');
        expect(svc.payNowKeyForCategory('RETAIL')).toBe('shop.payNowMinutes');
    });
});
