// =============================================================================
// Front-desk staff can check guests in (QR and AZM-ID search) for their own
// business: the owner, or an ACTIVE employee whose role grants
// reservations.manage, acts for that business, and the check-in authority
// compares the reservation's business with it, by id. Anyone else acts for
// no business and is refused before anything is checked in.
//
// It used to answer with the business owner's user id, which the authority
// compared with the reservation's business owner: staff of one of an owner's
// businesses could check in guests of the owner's other businesses.
// =============================================================================

jest.mock('../src/config/logger', () => ({ error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() }));
jest.mock('../middleware/requirePermission', () => ({
    resolveBusinessContext: jest.fn(),
    resolvePermissions: jest.fn(),
    requirePermission: () => (req, res, next) => next(),
}));

const perm = require('../middleware/requirePermission');
const { _checkInActor } = require('../controllers/marketplaceController');

const db = { businessProfile: { findUnique: jest.fn(async ({ where }) => ({ id: where.id, userId: 20 })) } };
const req = (id) => ({ method: 'POST', user: { id } });

describe('who checks guests in', () => {
    beforeEach(() => { perm.resolveBusinessContext.mockReset(); perm.resolvePermissions.mockReset(); });

    test('the owner acts for their business', async () => {
        perm.resolveBusinessContext.mockResolvedValue({ businessProfileId: 'bp-h', isBusinessOwner: true, isEmployee: false });
        expect(await _checkInActor(db, req(20))).toEqual({ businessProfileId: 'bp-h', transit: true });
    });

    test('front-desk staff with reservations.manage act for their employer', async () => {
        perm.resolveBusinessContext.mockResolvedValue({ businessProfileId: 'bp-h', isBusinessOwner: false, isEmployee: true });
        perm.resolvePermissions.mockResolvedValue(['reservations.view', 'reservations.manage']);
        expect(await _checkInActor(db, req(31))).toEqual({ businessProfileId: 'bp-h', transit: false });
        expect(perm.resolvePermissions).toHaveBeenCalledWith(db, 31, 'bp-h');
    });

    test('staff without it, and people with no business, act for none', async () => {
        perm.resolveBusinessContext.mockResolvedValue({ businessProfileId: 'bp-h', isBusinessOwner: false, isEmployee: true });
        perm.resolvePermissions.mockResolvedValue(['reservations.view']);
        expect(await _checkInActor(db, req(32))).toBeNull();
        perm.resolveBusinessContext.mockResolvedValue(null);
        expect(await _checkInActor(db, req(33))).toBeNull();
    });

    // An AZM-ID search adds the passenger's transit bookings, ID name and ID
    // status only for the owner or staff with a transit manifest permission.
    test('front-desk staff see reservations, not the passenger transit details', async () => {
        perm.resolveBusinessContext.mockResolvedValue({ businessProfileId: 'bp-h', isBusinessOwner: false, isEmployee: true });
        perm.resolvePermissions.mockResolvedValue(['reservations.manage']);
        expect(await _checkInActor(db, req(31))).toEqual({ businessProfileId: 'bp-h', transit: false });
        perm.resolvePermissions.mockResolvedValue(['reservations.manage', 'transit.manifests.view']);
        expect(await _checkInActor(db, req(31))).toEqual({ businessProfileId: 'bp-h', transit: true });
    });
});
