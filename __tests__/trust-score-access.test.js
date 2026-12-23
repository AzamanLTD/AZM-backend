// =============================================================================
// GET /api/marketplace/trust-score/:azamanId — any signed-in user could read
// any customer's trust score. Now: the customer, an admin, or a business the
// customer has dealt with (a reservation, a trip, an order). Anyone else reads
// it as not found, so an AZM-ID cannot be probed.
// =============================================================================

jest.mock('../src/config/logger', () => ({ error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() }));
jest.mock('../services/businessActor', () => ({ resolveBusinessActor: jest.fn() }));
jest.mock('../services/customerTrustScoreService', () => ({ getTrustScore: jest.fn(async () => ({ score: 87 })) }));

const { resolveBusinessActor } = require('../services/businessActor');
const ctrl = require('../controllers/marketplaceController');

const prismaFor = ({ dealt = 0 } = {}) => ({
    user: { findFirst: jest.fn(async () => ({ id: 10 })) },
    reservation: { count: jest.fn(async () => dealt) },
    transitBooking: { count: jest.fn(async () => 0) },
    businessOrder: { count: jest.fn(async () => 0) },
});
const call = async (user, prisma) => {
    const r = {}; r.status = jest.fn(() => r); r.json = jest.fn(() => r);
    await ctrl.getCustomerTrustScore({ prisma, app: { get: () => prisma }, params: { azamanId: 'AZM-000000010' }, user }, r);
    return { status: r.status.mock.calls.length ? r.status.mock.calls[0][0] : 200, body: r.json.mock.calls[0][0] };
};

beforeEach(() => jest.clearAllMocks());

test('the customer reads their own', async () => {
    expect((await call({ id: 10 }, prismaFor())).body.score).toBe(87);
});

test('a business the customer has dealt with reads it', async () => {
    resolveBusinessActor.mockResolvedValue({ businessProfileId: 'bp-1' });
    const prisma = prismaFor({ dealt: 1 });
    const out = await call({ id: 31 }, prisma);
    expect(out.body.score).toBe(87);
    expect(prisma.reservation.count).toHaveBeenCalledWith({ where: { businessProfileId: 'bp-1', customerId: 10 } });
});

test('a business with no dealings, or a stranger, reads it as not found', async () => {
    resolveBusinessActor.mockResolvedValue({ businessProfileId: 'bp-2' });
    expect((await call({ id: 31 }, prismaFor({ dealt: 0 }))).status).toBe(404);
    resolveBusinessActor.mockResolvedValue(null);
    expect((await call({ id: 99 }, prismaFor())).status).toBe(404);
});

test('an admin reads it', async () => {
    expect((await call({ id: 1, role: 'ADMIN' }, prismaFor())).body.score).toBe(87);
});
