const history = require('../controllers/rideSearchHistory');

function store() {
    const records = new Map();
    const prisma = {
        rideSearchHistory: {
            findUnique: async ({ where }) => records.get(where.ownerId),
            upsert: async ({ create }) => records.set(create.ownerId, create),
            deleteMany: async ({ where }) => records.delete(where.ownerId),
        },
        $transaction: jest.fn(fn => fn(prisma)),
    };
    const call = async (id, method, body) => {
        const req = { user: { id }, method, body, app: { get: () => prisma } };
        const res = { set: jest.fn(), status: jest.fn().mockReturnThis(), json: jest.fn() };
        await history(req, res);
        expect(res.set).toHaveBeenCalledWith('Cache-Control', 'private, no-store');
        return { status: res.status.mock.calls[0]?.[0] ?? 200, ...res.json.mock.calls[0][0] };
    };
    return { call, prisma };
}

test('each account can only see and clear its own routes', async () => {
    const { call } = store();
    await call(7, 'POST', { from: ' Accra ', to: 'Tamale', ownerId: 5 });
    expect((await call(5, 'GET')).routes).toEqual([]);
    await call(5, 'DELETE');
    expect((await call(7, 'GET')).routes).toEqual([{ from: 'Accra', to: 'Tamale' }]);
    await call(7, 'DELETE');
    expect((await call(7, 'GET')).routes).toEqual([]);
});
test('six most recent pairs survive and repeats move to the front', async () => {
    const { call } = store();
    for (let i = 0; i < 9; i++) await call(1, 'POST', { to: 'Stop ' + i });
    const result = await call(1, 'POST', { to: 'Stop 5' });
    expect(result.routes.map(r => r.to)).toEqual([5, 8, 7, 6, 4, 3].map(i => 'Stop ' + i));
});
test.each([{}, { from: {} }, { to: ' ' }, { from: 'a'.repeat(121) }])('invalid search is discarded %j', async body => {
    const { call } = store();
    expect((await call(7, 'POST', body)).status).toBe(400);
});
test('a racing first record retries, an unavailable store never reports success', async () => {
    const { call, prisma } = store();
    prisma.$transaction.mockRejectedValueOnce({ code: 'P2034' });
    expect((await call(7, 'POST', { from: 'Accra' })).routes).toHaveLength(1);
    prisma.$transaction.mockRejectedValue(new Error('offline'));
    expect((await call(7, 'POST', { from: 'Accra' })).status).toBe(503);
});
