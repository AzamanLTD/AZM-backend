'use strict';

// =============================================================================
// Creating one of Azaman's own testing businesses, one per vertical.
//
// The business is made with the mark already on, unverified, with an audit row
// in the same transaction that names the admin who made it. It then gets a
// little starter content so every page of its vertical has something to show.
//
// All of them belong to one house account (HOUSE_ACCOUNT), not to the admin.
// An owner cannot order from, book with or write to their own business, so an
// admin who owned them could not try them as a customer. Nobody can sign in to
// the house account: its password is not a hash, so no password matches it, and
// its address cannot receive mail. An admin works in the businesses through the
// business portal (middleware/requirePermission authorizeAdminImpersonation).
//
// The content says plainly that it is a test: every name starts with "Test",
// the address says it is not a real place, and there are no reviews, ratings,
// phone numbers, photos of real things or customers. Prices are round cedi
// figures; no money can be charged (middleware/testingBusinessMoney).
//
// A piece of content that cannot be made never undoes the business. It is
// named in the answer (`starter.missing`), so nothing is reported as made
// before it is, and the owner can add it in the business portal.
// =============================================================================

const crypto = require('node:crypto');
const logger = require('../src/config/logger');
const { audit } = require('../utils/audit');
const { isCategoryAvailable, unavailableMessage } = require('./businessCategoryAvailability');
const { TestingBusinessError } = require('./testingBusiness');

const DAY_MS = 24 * 60 * 60 * 1000;
const TRIP_DAYS = 14;

const VERTICALS = Object.freeze({
    EAT: Object.freeze({ category: 'FOOD_BEVERAGE', name: 'Azaman Eats' }),
    SHOP: Object.freeze({ category: 'RETAIL', name: 'Azaman Shop' }),
    STAY: Object.freeze({ category: 'HOSPITALITY', name: 'Azaman Stay' }),
    RIDE: Object.freeze({ category: 'LOGISTICS', name: 'Azaman Ride' }),
    FUEL: Object.freeze({ category: 'FUEL', name: 'Azaman Fuel' }),
});

const HOUSE_ACCOUNT = Object.freeze({
    username: 'azaman.testing',
    email: 'testing-businesses@azaman.invalid',
    displayName: 'Azaman testing',
    password: '!no-sign-in:azaman-testing-businesses',
});

const ABOUT = 'A testing business run by Azaman to try the app. Nothing here is for sale and no money is taken.';
const ITEM_NOTE = 'A test item. Nothing is prepared, sold or delivered.';
const ALL_DAY = Object.freeze(Object.fromEntries(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].map((d) => [d, '00:00-23:59'])));

const MENUS = Object.freeze({
    EAT: [
        { section: 'Test mains', items: [
            { name: 'Test jollof', priceGhs: '40.00', preparationMins: 15 },
            { name: 'Test waakye', priceGhs: '35.00', preparationMins: 10,
                modifierGroups: [{ name: 'Test extras', maxSelection: 2, options: [{ name: 'Test egg', priceDeltaGhs: '5.00' }, { name: 'Test plantain', priceDeltaGhs: '8.00' }] }] },
        ] },
        { section: 'Test drinks', items: [{ name: 'Test sobolo', priceGhs: '10.00', preparationMins: 2 }] },
    ],
    SHOP: [
        { section: 'Test shelf', items: [
            { name: 'Test T-shirt', priceGhs: '80.00' },
            { name: 'Test notebook', priceGhs: '15.00' },
            { name: 'Test water bottle', priceGhs: '45.00' },
        ] },
    ],
    FUEL: [
        { section: 'Test station shop', items: [{ name: 'Test engine oil, 1 litre', priceGhs: '95.00' }] },
    ],
});

const ROOMS = Object.freeze([
    { roomNumber: 'T101', roomType: 'STANDARD', floor: 1, capacity: 2, bedConfig: '1 QUEEN', basePriceGhs: '300.00' },
    { roomNumber: 'T102', roomType: 'DELUXE', floor: 1, capacity: 2, bedConfig: '1 KING', basePriceGhs: '450.00' },
    { roomNumber: 'T201', roomType: 'SUITE', floor: 2, capacity: 4, bedConfig: '2 QUEEN', basePriceGhs: '800.00' },
]);

const newBizId = () => `BIZ-${crypto.randomInt(100000000, 1000000000)}`;

/** Four rows of four, windows on the outside. */
function seatLayout(rows = 4, cols = 4) {
    const cells = [];
    for (let row = 1; row <= rows; row++) {
        for (let col = 1; col <= cols; col++) {
            cells.push({ seatId: `${row}${'ABCD'[col - 1]}`, row, col, type: col === 1 || col === cols ? 'WINDOW' : 'AISLE', tier: 'STANDARD' });
        }
    }
    return { layout: cells, rows, cols };
}

/**
 * The verticals a testing business can be made for, the one each has, and the
 * newest one taken down (it can be brought back instead of making another).
 */
async function listVerticals(prisma) {
    const rows = await prisma.businessProfile.findMany({
        where: { isTesting: true },
        orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
        select: { id: true, bizId: true, businessName: true, category: true, isSuspended: true },
    });
    const out = [];
    for (const [vertical, { category, name }] of Object.entries(VERTICALS)) {
        out.push({
            vertical,
            category,
            suggestedName: name,
            available: await isCategoryAvailable(prisma, category),
            business: rows.find((r) => r.category === category && !r.isSuspended) || null,
            takenDown: rows.find((r) => r.category === category && r.isSuspended) || null,
        });
    }
    return out;
}

function readRequest(body) {
    const vertical = VERTICALS[String((body && body.vertical) || '').trim().toUpperCase()];
    if (!vertical) {
        throw new TestingBusinessError(`vertical must be one of ${Object.keys(VERTICALS).join(', ')}.`, 400, 'VERTICAL_INVALID');
    }
    const given = body.businessName;
    const businessName = given === undefined || given === null || String(given).trim() === '' ? vertical.name : String(given).trim();
    if (businessName.length < 2 || businessName.length > 100) {
        throw new TestingBusinessError('The name must be 2 to 100 characters.', 400, 'NAME_INVALID');
    }
    return { vertical: String(body.vertical).trim().toUpperCase(), category: vertical.category, businessName };
}

/**
 * The account every testing business belongs to, made the first time one is
 * created. A row with the name that is not the house account (its password
 * would let someone sign in) is never given a business.
 */
async function houseAccountId(tx) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('testing-business:house-account'))`;
    const found = await tx.user.findFirst({
        where: { OR: [{ username: HOUSE_ACCOUNT.username }, { email: HOUSE_ACCOUNT.email }] },
        select: { id: true, username: true, email: true, password: true, role: true },
    });
    if (found) {
        const ours = found.username === HOUSE_ACCOUNT.username && found.email === HOUSE_ACCOUNT.email
            && found.password === HOUSE_ACCOUNT.password && found.role === 'USER';
        if (!ours) throw new TestingBusinessError('The account that owns the testing businesses was changed, so nothing was made.', 409, 'TESTING_ACCOUNT_CHANGED');
        return found.id;
    }
    const { IdentityService } = require('./identity/identity.service');
    const made = await tx.user.create({
        data: { ...HOUSE_ACCOUNT, azamanId: await new IdentityService(tx).generateUniqueAzamanId(tx) },
        select: { id: true },
    });
    return made.id;
}

async function createProfile(prisma, { category, businessName, actor, ipAddress }) {
    return prisma.$transaction(async (tx) => {
        // Two presses of the button must not make two of a kind.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`testing-business:${category}`}))`;
        const existing = await tx.businessProfile.findFirst({
            where: { isTesting: true, isSuspended: false, category },
            select: { bizId: true, businessName: true },
        });
        if (existing) {
            throw new TestingBusinessError(`${existing.businessName} (${existing.bizId}) is already the testing business for this vertical. Take it down first to make another.`, 409, 'TESTING_BUSINESS_EXISTS');
        }
        let bizId = newBizId();
        for (let i = 0; i < 8 && await tx.businessProfile.findUnique({ where: { bizId }, select: { id: true } }); i++) bizId = newBizId();

        const business = await tx.businessProfile.create({
            data: {
                userId: await houseAccountId(tx),
                bizId,
                businessName,
                category,
                isTesting: true,
                description: ABOUT,
                country: 'GH',
                selfServiceDineIn: category === 'FOOD_BEVERAGE',
                acceptsReservations: category === 'FOOD_BEVERAGE' || category === 'HOSPITALITY',
                // Held payment is real money, so it is never offered here.
                businessMeta: { escrowProtection: { enabled: false } },
            },
            select: { id: true, userId: true, bizId: true, businessName: true, category: true, isTesting: true, isVerified: true, isSuspended: true, kybStatus: true, createdAt: true },
        });
        await audit(tx, {
            actorId: actor.id,
            actorName: actor.username,
            action: 'BUSINESS_TESTING_CREATED',
            targetType: 'BUSINESS_PROFILE',
            targetId: business.id,
            metadata: { bizId, businessName, category },
            ipAddress: ipAddress || null,
        }, { throwOnError: true });
        return business;
    });
}

async function addCatalogue(prisma, business, vertical, priceActor) {
    const { createProduct } = require('./businessProductService');
    let order = 0;
    for (const { section, items } of MENUS[vertical]) {
        const row = await prisma.catalogSection.create({
            data: { businessProfileId: business.id, name: section, displayOrder: order++ },
            select: { id: true },
        });
        for (const item of items) {
            await createProduct(prisma, { ...item, description: ITEM_NOTE, businessProfileId: business.id, catalogSectionId: row.id, priceActor });
        }
    }
}

async function addRooms(prisma, business, location) {
    await prisma.hotelRoom.createMany({
        data: ROOMS.map((room) => ({
            ...room,
            businessProfileId: business.id,
            locationId: location ? location.id : null,
            basePriceUsdc: 0, // read everywhere as "no USDC price"
            amenities: ['AC', 'WIFI', 'TV'],
            notes: 'Test room',
        })),
    });
}

async function addTrips(prisma, business, now) {
    const { saveVehicleSeatMap } = require('./transitSeatLayout');
    const vehicle = await prisma.transitVehicle.create({
        data: { businessProfileId: business.id, type: 'VAN', capacity: 16, licensePlate: 'TEST 01', driverName: 'Test driver' },
        select: { id: true },
    });
    const seats = seatLayout();
    await saveVehicleSeatMap(prisma, { vehicleId: vehicle.id, ...seats });
    const route = { routeName: 'Test route', origin: 'Accra (test)', destination: 'Kumasi (test)' };
    await prisma.transitRouteTemplate.create({
        data: {
            businessProfileId: business.id, vehicleId: vehicle.id, name: route.routeName, origin: route.origin,
            destination: route.destination, typicalFareGhs: '120.00', typicalDurationMins: 300, defaultDepartureTimes: ['08:00', '15:00'],
        },
    });
    const midnight = Math.floor(now.getTime() / DAY_MS) * DAY_MS;
    const trips = [];
    for (let day = 1; day <= TRIP_DAYS; day++) {
        for (const hour of [8, 15]) {
            const departureAt = new Date(midnight + day * DAY_MS + hour * 60 * 60 * 1000);
            trips.push({
                businessProfileId: business.id, vehicleId: vehicle.id, ...route,
                departureAt, arrivalAt: new Date(departureAt.getTime() + 5 * 60 * 60 * 1000),
                fareUsdc: 0, fareGhs: '120.00', availableSeats: seats.layout.length,
            });
        }
    }
    await prisma.transitTrip.createMany({ data: trips });
}

async function publishStorefront(prisma, business) {
    const { openExperienceSafe } = require('./storefrontDraftMutationSafeService');
    const { publishLayoutSafe } = require('./storefrontPublishSafeService');
    const experience = require('./experienceBlueprintService');
    await openExperienceSafe(prisma, business.id, business.category, experience.getExperienceBlueprint({ category: business.category, businessMeta: null }));
    await publishLayoutSafe(prisma, business.id, business.userId);
}

/**
 * Make the testing business of a vertical. Resolves to
 * { business, starter: { made: string[], missing: string[] } }.
 */
async function createTestingBusiness(prisma, { body, actor, ipAddress = null, now = new Date() }) {
    const { vertical, category, businessName } = readRequest(body);
    if (!(await isCategoryAvailable(prisma, category))) {
        throw new TestingBusinessError(unavailableMessage(category), 409, 'CATEGORY_NOT_AVAILABLE');
    }
    const business = await createProfile(prisma, { category, businessName, actor, ipAddress });

    const made = [];
    const missing = [];
    const step = async (name, run) => {
        try {
            const result = await run();
            made.push(name);
            return result;
        } catch (err) {
            logger.error({ err, bizId: business.bizId, step: name }, '[testingBusiness] a piece of starter content was not made');
            missing.push(name);
            return null;
        }
    };

    const { createLocation, createTable } = require('./businessLocationService');
    const location = await step('branch', () => createLocation(prisma, {
        businessProfileId: business.id, label: 'Test branch', address: 'Test address, not a real place',
        city: 'Accra', region: 'Greater Accra', country: 'GH', latitude: 5.6037, longitude: -0.187,
        operatingHours: ALL_DAY, isPrimary: true,
    }));
    if (vertical === 'EAT' && location) {
        await step('tables', async () => {
            for (const label of ['Test table 1', 'Test table 2', 'Test table 3', 'Test table 4']) {
                await createTable(prisma, { businessProfileId: business.id, locationId: location.id, label });
            }
        });
    }
    if (MENUS[vertical]) await step('products', () => addCatalogue(prisma, business, vertical, { type: 'ADMIN', id: String(actor.id) }));
    if (vertical === 'STAY') await step('rooms', () => addRooms(prisma, business, location));
    if (vertical === 'RIDE') await step('trips', () => addTrips(prisma, business, now));
    await step('storefront', () => publishStorefront(prisma, business));

    return { business, starter: { made, missing } };
}

module.exports = { VERTICALS, TRIP_DAYS, HOUSE_ACCOUNT, listVerticals, createTestingBusiness, readRequest, seatLayout };
