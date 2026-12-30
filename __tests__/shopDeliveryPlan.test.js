const service = require('../services/shopFulfilmentService');

function store(overrides = {}) {
    const row = { businessMeta: { preserve: true }, ...overrides };
    const tx = {
        $queryRaw: async () => [row],
        businessProfile: {
            update: async ({ data }) => Object.assign(row, data),
            findUnique: async () => row,
        },
    };
    tx.$transaction = fn => fn(tx);
    return tx;
}

test('staff keep the courier order through delivery toggles and public options stay unchanged', async () => {
    const db = store();
    const deliveryPlan = { inHouse: true, couriers: ['Primary', 'Backup'] };
    await service.writeStoreOptions(db, 'store', { deliveryPlan });
    await service.writeStoreOptions(db, 'store', { delivery: false });
    expect(await service.readStoreOptions(db, 'store', true)).toEqual({ pickup: true, delivery: false, deliveryPlan });
    expect(await service.readStoreOptions(db, 'store')).toEqual({ pickup: true, delivery: false });
    expect((await db.businessProfile.findUnique()).businessMeta.preserve).toBe(true);
});

test.each([[], ['A', 'a '], ['one', 'two', 'three'], [null], ['  ']].map(couriers => ({ couriers })))(
    'refuses an invalid courier list $couriers', async ({ couriers }) => {
        await expect(service.writeStoreOptions(store(), 'store', {
            deliveryPlan: { inHouse: false, couriers },
        })).rejects.toMatchObject({ code: 'INVALID_DELIVERY_PLAN' });
    },
);

describe('Shop delivery routing at checkout', () => {
    const shop = { id: 'shop', category: 'RETAIL' };
    const plan = { inHouse: true, couriers: ['Parcel Desk'] };

    test('only configured delivery orders need a dispatch, based on the locked settings', async () => {
        const db = store({ category: 'RETAIL' });
        expect(await service.checkoutRouting(db, shop, 'DELIVERY')).toEqual({});
        await service.writeStoreOptions(db, shop.id, { deliveryPlan: plan });
        expect(await service.checkoutRouting(db, shop, 'DELIVERY')).toEqual({ shopCourier: { kind: 'UNASSIGNED' } });
        expect(await service.checkoutRouting(db, shop, 'PICKUP')).toEqual({});
        await service.writeStoreOptions(db, shop.id, { delivery: false });
        await expect(service.checkoutRouting(db, shop, 'DELIVERY')).rejects.toMatchObject({ code: 'DELIVERY_UNAVAILABLE' });
    });

    test.each([{ isSuspended: true }, { isPausedByOwner: true }, { category: 'FOOD_BEVERAGE' }])(
        'a store changed during checkout cannot receive this order (%o)', async changed => {
            const db = store({ category: 'RETAIL', ...changed });
            await expect(service.checkoutRouting(db, shop, 'DELIVERY')).rejects.toMatchObject({ code: 'STORE_UNAVAILABLE' });
        },
    );
});

describe('table-only restaurants', () => {
    const food = { id: 'cafe', category: 'FOOD_BEVERAGE', selfServiceDineIn: true };
    const off = { pickup: false, delivery: false };

    test.each([
        ['RETAIL', true, 'FULFILMENT_NEEDS_ONE'],
        ['HOSPITALITY', true, 'FULFILMENT_NEEDS_ONE'],
        ['FOOD_BEVERAGE', false, 'DINE_IN_REQUIRED'],
        ['FOOD_BEVERAGE', undefined, 'DINE_IN_REQUIRED'],
        ['FOOD_BEVERAGE', 'true', 'DINE_IN_REQUIRED'],
    ])('checks the locked %s profile with table ordering %j', async (category, selfServiceDineIn, code) => {
        const db = store({ category, selfServiceDineIn });
        await service.writeStoreOptions(db, 'cafe', { delivery: false });
        await expect(service.writeStoreOptions(db, 'cafe', { pickup: false, ...food }))
            .rejects.toMatchObject({ status: 409, code });
        expect(await service.readStoreOptions(db, 'cafe')).toEqual({ pickup: true, delivery: false });
    });

    test('pausing table orders leaves both switches off until staff reopen one', async () => {
        const db = store(food);
        const plan = { inHouse: true, couriers: ['Bike'] };
        expect(await service.writeStoreOptions(db, 'cafe', off)).toEqual(off);
        const row = await db.businessProfile.findUnique();
        row.selfServiceDineIn = false;
        await service.writeStoreOptions(db, 'cafe', { deliveryPlan: plan });
        expect(await service.writeStoreOptions(db, 'cafe', off)).toEqual({ ...off, deliveryPlan: plan });
        expect(await service.readStoreOptions(db, 'cafe', true)).toEqual({ ...off, deliveryPlan: plan });
        expect(await service.readStoreOptions(db, 'cafe')).toEqual(off);
        expect(row.businessMeta.preserve).toBe(true);
        await service.writeStoreOptions(db, 'cafe', { delivery: true });
        await expect(service.writeStoreOptions(db, 'cafe', { delivery: false }))
            .rejects.toMatchObject({ code: 'DINE_IN_REQUIRED' });
        expect(await service.readStoreOptions(db, 'cafe')).toEqual({ pickup: false, delivery: true });
    });

    test.each([
        [{}, 'PICKUP'],
        [{ fulfilment: 'PICKUP' }, 'PICKUP'],
        [{ fulfilment: 'DELIVERY', addressId: 'saved' }, 'DELIVERY'],
        [{ deliveryNotes: 'Ring Road' }, 'DELIVERY'],
        [{ items: [{ notes: 'Delivery' }] }, 'DELIVERY'],
    ])('refuses off-site orders before resolving an address for %j', async (choice, mode) => {
        const db = store(food);
        await service.writeStoreOptions(db, 'cafe', off);
        const business = await db.businessProfile.findUnique();
        await expect(service.fulfilmentForCheckout(db, { business, userId: 3, ...choice }))
            .rejects.toMatchObject({ status: 409, code: mode + '_UNAVAILABLE' });
    });

    test.each(['PICKUP', 'DELIVERY'])('rechecks %s when the restaurant changed during checkout', async mode => {
        const db = store(food);
        const before = await service.fulfilmentForCheckout(db, {
            business: food, userId: 3, deliveryNotes: mode === 'DELIVERY' ? 'High Street' : null,
        });
        expect(before.fulfilment).toBe(mode);
        await service.writeStoreOptions(db, 'cafe', off);
        await expect(service.confirmFoodFulfilment(db, food, before.fulfilment))
            .rejects.toMatchObject({ status: 409, code: mode + '_UNAVAILABLE' });
    });
});
