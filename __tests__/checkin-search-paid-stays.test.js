// =============================================================================
// Check-in search by AZM-ID tells front desk which stays were paid in the app
// (those check in by the guest's QR, or by an ID check) and whether this
// business allows ID checks.
// =============================================================================

jest.mock('../src/config/logger', () => ({ error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() }));

const { searchByAzamanId } = require('../services/qrCheckInService');

const prismaFor = ({ businessMeta = null } = {}) => ({
    businessProfile: { findUnique: jest.fn(async ({ where }) => (where.id === 'bp-1' ? { id: 'bp-1', userId: 7, businessMeta } : null)) },
    user: { findFirst: jest.fn(async () => ({ id: 10, username: 'ama', azamanId: 'AZM-000000010', profilePictureUrl: 'https://cdn/x.jpg' })) },
    reservation: {
        findMany: jest.fn(async () => [
            { id: 'r-paid', reservationRef: 'RES-1', status: 'CONFIRMED', escrowId: 'e1', escrow: { status: 'FUNDED' } },
            { id: 'r-cash', reservationRef: 'RES-2', status: 'CONFIRMED', escrowId: null, escrow: null },
            { id: 'r-gone', reservationRef: 'RES-3', status: 'CONFIRMED', escrowId: 'e3', escrow: { status: 'REFUNDED' } },
        ]),
    },
});

test('each stay says whether it was paid in the app; the escrow itself is not exposed', async () => {
    const db = prismaFor();
    const out = await searchByAzamanId(db, { azamanId: 'AZM-000000010', businessProfileId: 'bp-1' });
    // The business searched is the one acted for, by id.
    expect(db.reservation.findMany.mock.calls[0][0].where.businessProfileId).toBe('bp-1');
    expect(out.reservations.map((r) => [r.id, r.paid])).toEqual([['r-paid', true], ['r-cash', false], ['r-gone', false]]);
    expect(out.reservations[0].escrow).toBeUndefined();
    expect(out.customer.profilePictureUrl).toBe('https://cdn/x.jpg');
});

test('ID checks are allowed unless the business turned them off', async () => {
    expect((await searchByAzamanId(prismaFor(), { azamanId: 'AZM-000000010', businessProfileId: 'bp-1' })).idCheckAllowed).toBe(true);
    const off = prismaFor({ businessMeta: { stayCheckIn: { allowIdCheck: false } } });
    expect((await searchByAzamanId(off, { azamanId: 'AZM-000000010', businessProfileId: 'bp-1' })).idCheckAllowed).toBe(false);
});
