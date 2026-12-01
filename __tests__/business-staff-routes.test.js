// =============================================================================
// The rest of the owner-only business routes now resolve who acts for the
// business (services/businessActor), each with the right its job needs:
//   trips (transit.trips.*), vehicles and seat maps (transit.fleet.*),
//   locations and tables (locations.manage / restaurant.tables.manage),
//   the no-show penalty policy (settings.manage to change), the business
//   profile (settings.manage), the transit boarding policy (settings.manage to
//   change), reservation detail and counter-proposals (reservation rights).
// =============================================================================

jest.mock('../src/config/logger', () => ({ error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() }));
jest.mock('../services/businessActor', () => ({ actorProfile: jest.fn(), resolveBusinessActor: jest.fn() }));

const actorMod = require('../services/businessActor');
const marketplace = require('../controllers/marketplaceController');
const business = require('../controllers/businessController');
const locations = require('../controllers/businessLocationController');
const penalty = require('../controllers/marketplacePenaltyController');
const transit = require('../controllers/transitController');

const res = () => { const r = {}; r.status = jest.fn(() => r); r.json = jest.fn(() => r); return r; };
const reqFor = (prisma, extra = {}) => ({ app: { get: (k) => (k === 'prisma' ? prisma : null) }, prisma, user: { id: 31 }, params: {}, query: {}, body: {}, ...extra });
const keysAsked = () => actorMod.actorProfile.mock.calls.map((c) => c[2]);

beforeEach(() => jest.clearAllMocks());

test('trips: the list asks for a trips right and reads the business trips', async () => {
    actorMod.actorProfile.mockResolvedValue({ id: 'bp-1' });
    const prisma = { transitTrip: { findMany: jest.fn(async () => []), count: jest.fn(async () => 0) } };
    const r = res();
    await marketplace.listMyTransitTrips(reqFor(prisma), r);
    expect(keysAsked()[0]).toEqual(['transit.trips.view', 'transit.trips.manage']);
    // Every part of the list (upcoming, then the rest) reads that business.
    for (const [args] of prisma.transitTrip.findMany.mock.calls) {
        expect(args.where.AND[0]).toEqual(expect.objectContaining({ businessProfileId: 'bp-1' }));
    }
    expect(prisma.transitTrip.findMany).toHaveBeenCalled();
});

test('vehicles: changing the fleet asks for transit.fleet.manage; without it nothing is written', async () => {
    actorMod.actorProfile.mockResolvedValue(null);
    const prisma = { transitVehicle: { create: jest.fn() } };
    const r = res();
    await business.createVehicle(reqFor(prisma, { body: { type: 'BUS', capacity: 30 } }), r);
    expect(keysAsked()[0]).toEqual(['transit.fleet.manage']);
    expect(prisma.transitVehicle.create).not.toHaveBeenCalled();
    expect(r.status.mock.calls[0][0]).toBeGreaterThanOrEqual(400);
});

test('locations: creating one asks for locations.manage', async () => {
    actorMod.resolveBusinessActor.mockResolvedValue({ businessProfileId: 'bp-1' });
    actorMod.actorProfile.mockResolvedValue(null);
    const r = res();
    await locations.createLocation(reqFor({}, { body: { name: 'Osu branch' } }), r);
    expect(keysAsked()[0]).toEqual(['locations.manage']);
    expect(r.status).toHaveBeenCalledWith(403);
});

test('penalty policy: reading allows reservation staff; changing needs settings.manage', async () => {
    actorMod.actorProfile.mockResolvedValue(null);
    await penalty.getPolicy(reqFor({}), res());
    await penalty.updatePolicy(reqFor({}), res());
    expect(keysAsked()).toEqual([
        ['settings.manage', 'reservations.view', 'reservations.manage'],
        ['settings.manage'],
    ]);
});

test('transit boarding policy: changing it needs settings.manage', async () => {
    actorMod.resolveBusinessActor.mockResolvedValue(null);
    const r = res();
    await transit.setBoardingPolicy(reqFor({}, { body: { allowIdCheck: false } }), r);
    expect(actorMod.resolveBusinessActor.mock.calls[0][2]).toEqual({ anyOf: ['settings.manage'] });
    expect(r.status).toHaveBeenCalledWith(403);
});

test('business profile: editing it needs settings.manage', async () => {
    actorMod.resolveBusinessActor.mockResolvedValue(null);
    const r = res();
    await business.updateBusinessProfile(reqFor({}, { body: { description: 'x' } }), r);
    expect(actorMod.resolveBusinessActor.mock.calls[0][2]).toEqual({ anyOf: ['settings.manage'] });
    expect(r.status).toHaveBeenCalledWith(403);
});
