'use strict';

// =============================================================================
// What Azaman's testing businesses (services/testingBusiness) need so that
// every journey in them can be walked to its end, today and in a month:
//
//   Eat    drinks go to the bar, the rest to the kitchen
//   Shop   goods are counted, some by size, and one is nearly gone
//   Stay   a small menu, so that room service has something to bring
//   Ride   a van that goes back and forth every two hours, two weeks ahead
//   Fuel   a price board, said again before it grows old
//   All    Azaman's administrators are managers there, so they can open each
//          one from their own phone and hear when a customer writes
//
// It runs when one is made (services/testingBusinessStarter) and every hour
// after that (src/workers), for the ones that were made earlier too. It only
// fills what is empty. What somebody set in the business portal stays as it
// is: goods that are counted, a station that was chosen, a word on fuel that a
// person gave.
// =============================================================================

const logger = require('../src/config/logger');

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const TRIP_DAYS = 14;
// Boarding opens an hour before a coach leaves, so one can always be tried soon.
const TRIP_HOURS = Object.freeze([6, 8, 10, 12, 14, 16, 18, 20]);
const TRIP_LENGTH_MS = 90 * 60 * 1000;
const ROUTE = Object.freeze({ routeName: 'Test route', origin: 'Accra (test)', destination: 'Kumasi (test)' });
const WAY_BACK = Object.freeze({ routeName: 'Test route back', origin: ROUTE.destination, destination: ROUTE.origin });
const FARE_GHS = '120.00';

const FUEL = Object.freeze([
    { grade: 'PETROL', isAvailable: true, priceGhs: '15.00' },
    { grade: 'PREMIUM', isAvailable: true, priceGhs: '17.00' },
    { grade: 'DIESEL', isAvailable: true, priceGhs: '16.00' },
    { grade: 'LPG', isAvailable: false, priceGhs: '18.00' },
]);

const STATIONS = Object.freeze({ 'Test drinks': 'BAR', 'Test desserts': 'DESSERT' });

const COUNTS = Object.freeze({
    'Test T-shirt': { sizes: { S: 4, M: 6, L: 2, XL: 0 } },
    'Test tote bag': { left: 12 },
    'Test notebook': { left: 40 },
    'Test water bottle': { left: 15 },
    'Test mug': { left: 20 },
    'Test lamp': { left: 1 },
    'Test candle': { left: 30 },
    'Test headphones': { left: 5 },
});

const locked = (prisma, businessId, run) => prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`testing-business:upkeep:${businessId}`}))`;
    return run(tx);
});

async function setStations(prisma, business) {
    if (await prisma.catalogSection.count({ where: { businessProfileId: business.id, station: { not: null } } })) return 0;
    let changed = 0;
    for (const [name, station] of Object.entries(STATIONS)) {
        changed += (await prisma.catalogSection.updateMany({ where: { businessProfileId: business.id, name, station: null }, data: { station } })).count;
    }
    return changed;
}

/** Only while nothing in the shop is counted yet. */
async function countGoods(prisma, business) {
    return locked(prisma, business.id, async (tx) => {
        if (await tx.businessProduct.count({ where: { businessProfileId: business.id, stockQty: { not: null } } })) return 0;
        let changed = 0;
        for (const [name, { left, sizes }] of Object.entries(COUNTS)) {
            const row = await tx.businessProduct.findFirst({ where: { businessProfileId: business.id, name, isActive: true }, select: { id: true, variants: true } });
            if (!row) continue;
            const hasOptions = Array.isArray(row.variants) ? row.variants.length > 0 : Boolean(row.variants);
            if (sizes && hasOptions) continue;
            await tx.businessProduct.update({
                where: { id: row.id },
                data: sizes ? {
                    variants: Object.keys(sizes).map((size) => ({ name: size })),
                    sizeStock: { group: 'Size', left: sizes },
                    stockQty: Object.values(sizes).reduce((sum, n) => sum + n, 0),
                } : { stockQty: left },
            });
            changed += 1;
        }
        return changed;
    });
}

/**
 * Departures of the test van for today and the days after, both ways in turn.
 * A time at which the van is already out is left alone, so running this again
 * adds only the day that came into sight.
 */
async function addTrips(prisma, business, now) {
    return locked(prisma, business.id, async (tx) => {
        const vehicle = await tx.transitVehicle.findFirst({
            where: { businessProfileId: business.id, licensePlate: 'TEST 01', isActive: true },
            select: { id: true, seatMap: { select: { layout: true } } },
        });
        if (!vehicle) return 0;
        const midnight = Math.floor(now.getTime() / DAY_MS) * DAY_MS;
        const taken = await tx.transitTrip.findMany({
            where: { vehicleId: vehicle.id, departureAt: { gte: new Date(midnight - DAY_MS) } },
            select: { departureAt: true, arrivalAt: true },
        });
        const { bookableSeats } = require('./transitSeatLayout');
        const seats = bookableSeats(vehicle.seatMap ? vehicle.seatMap.layout : null).length;
        if (!seats) return 0;
        const trips = [];
        for (let day = 0; day <= TRIP_DAYS; day++) {
            TRIP_HOURS.forEach((hour, turn) => {
                const from = midnight + day * DAY_MS + hour * HOUR_MS;
                const to = from + TRIP_LENGTH_MS;
                if (from <= now.getTime()) return;
                if (taken.some((t) => t.departureAt.getTime() < to && (t.arrivalAt || new Date(t.departureAt.getTime() + TRIP_LENGTH_MS)).getTime() > from)) return;
                trips.push({
                    businessProfileId: business.id, vehicleId: vehicle.id, ...(turn % 2 ? WAY_BACK : ROUTE),
                    departureAt: new Date(from), arrivalAt: new Date(to), fareUsdc: 0, fareGhs: FARE_GHS, availableSeats: seats,
                });
            });
        }
        if (trips.length) await tx.transitTrip.createMany({ data: trips });
        return trips.length;
    });
}

/** A line nobody signed is the house's own word: it is said again while it is still fresh. */
async function keepBoard(prisma, business, now) {
    const [station] = await prisma.businessLocation.findMany({
        where: { businessProfileId: business.id, isActive: true }, orderBy: [{ isPrimary: 'desc' }, { createdAt: 'asc' }], take: 1,
        select: { id: true, _count: { select: { fuelBoard: true } } },
    });
    if (!station) return 0;
    if (station._count.fuelBoard === 0) {
        const { count } = await prisma.fuelBoardEntry.createMany({
            data: FUEL.map((line) => ({ ...line, locationId: station.id, saidAt: now, pricedAt: now })), skipDuplicates: true,
        });
        return count;
    }
    await prisma.fuelBoardEntry.updateMany({ where: { locationId: station.id, saidById: null }, data: { saidAt: now } });
    await prisma.fuelBoardEntry.updateMany({ where: { locationId: station.id, pricedById: null, priceGhs: { not: null } }, data: { pricedAt: now } });
    return 0;
}

// The staff row this file gives an administrator, known again by its title.
const TEAM_TITLE = 'Azaman team';

/**
 * Azaman's administrators work in it as managers, by an ordinary staff row: the
 * app carries no administrator power, and needs none for this. A row somebody
 * paused, ended or changed stays as they left it. Whoever is no longer an
 * administrator leaves the team.
 */
async function addTeam(prisma, business, now) {
    const admins = (await prisma.user.findMany({ where: { role: 'ADMIN' }, select: { id: true } })).map(({ id }) => id);
    await prisma.businessEmployee.updateMany({
        where: { businessProfileId: business.id, title: TEAM_TITLE, status: { not: 'TERMINATED' }, userId: { notIn: admins } },
        data: { status: 'TERMINATED', terminationDate: now },
    });
    const { count } = await prisma.businessEmployee.createMany({
        data: admins.filter((id) => id !== business.userId).map((userId) => ({
            businessProfileId: business.id, userId, role: 'MANAGER', title: TEAM_TITLE, permissions: ['*'], hireDate: now,
        })),
        skipDuplicates: true,
    });
    return count;
}

const NEEDS = Object.freeze({
    FOOD_BEVERAGE: [['stations', setStations]],
    RETAIL: [['stock', countGoods]],
    HOSPITALITY: [['menu', (prisma, business) => require('./testingBusinessStarter').addMenuOnce(prisma, business, 'STAY')]],
    LOGISTICS: [['trips', addTrips]],
    FUEL: [['prices', keepBoard]],
});

/** [name, () => count] for each thing this kind of business needs. */
const needsOf = (prisma, business, now = new Date()) => (NEEDS[business.category] || []).map(([name, run]) => [name, () => run(prisma, business, now)]);

/** Every testing business that is up. One that fails does not stop the others. */
async function keepTestingBusinessesReady(prisma, now = new Date()) {
    const businesses = await prisma.businessProfile.findMany({
        where: { isTesting: true, isSuspended: false },
        select: { id: true, bizId: true, userId: true, category: true },
    });
    const added = {};
    for (const business of businesses) {
        for (const [name, run] of [...needsOf(prisma, business, now), ['team', () => addTeam(prisma, business, now)]]) {
            try {
                const count = await run();
                if (count) added[`${business.bizId} ${name}`] = count;
            } catch (err) {
                logger.error({ err, bizId: business.bizId, need: name }, '[testingBusiness] could not be kept ready');
            }
        }
    }
    if (Object.keys(added).length) logger.info({ added }, '[testingBusiness] filled up');
    return added;
}

module.exports = { ROUTE, TRIP_DAYS, TRIP_HOURS, FARE_GHS, needsOf, keepTestingBusinessesReady };
