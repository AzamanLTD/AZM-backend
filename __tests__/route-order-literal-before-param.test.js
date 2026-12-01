// =============================================================================
// A literal path is answered by its own handler, not by a :param route
// registered before it.
//
// routes/marketplaceRoutes.js registered GET /business/:bizId before GET
// /business/trips, so /api/marketplace/business/trips was answered as bizId
// "trips" (404 "Business not found.") and listMyTransitTrips was never
// reached: the portal's trips page and its home-page trip count were empty.
//
// For every GET route in the two routers that serve /business/<word> paths,
// a request for that route's own path must reach that route first. Express
// picks the first registered layer that matches, so this walks the router's
// own stack the way Express does.
// =============================================================================

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const marketplaceRouter = require('../routes/marketplaceRoutes');
const businessRouter = require('../routes/businessRoutes');
const marketplaceCtrl = require('../controllers/marketplaceController');

const getRoutes = (router) => router.stack.filter((l) => l.route && l.route.methods.get);
// The route's own path with each :param filled in.
const concrete = (path) => path.replace(/:[A-Za-z_]+/g, 'sample-value');
const firstMatch = (router, path) => getRoutes(router).find((l) => l.match(path));

describe.each([
    ['marketplaceRoutes (/api/marketplace)', marketplaceRouter],
    ['businessRoutes (/api/business)', businessRouter],
])('%s', (_name, router) => {
    test('every GET route is reached by its own path', () => {
        const shadowed = [];
        for (const layer of getRoutes(router)) {
            const path = concrete(layer.route.path);
            const hit = firstMatch(router, path);
            if (hit !== layer) shadowed.push(`${layer.route.path} is answered by ${hit.route.path}`);
        }
        expect(shadowed).toEqual([]);
    });
});

test('GET /api/marketplace/business/trips reaches listMyTransitTrips', () => {
    const hit = firstMatch(marketplaceRouter, '/business/trips');
    expect(hit.route.path).toBe('/business/trips');
    expect(hit.route.stack.map((s) => s.handle)).toContain(marketplaceCtrl.listMyTransitTrips);
});

test('a business id still reaches the public business detail', () => {
    const hit = firstMatch(marketplaceRouter, '/business/BIZ-123');
    expect(hit.route.path).toBe('/business/:bizId');
});
