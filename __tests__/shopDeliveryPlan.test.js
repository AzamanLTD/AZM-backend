const service = require('../services/shopFulfilmentService');

function store() {
    const row = { businessMeta: { preserve: true } };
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
