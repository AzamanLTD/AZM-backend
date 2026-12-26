'use strict';

// =============================================================================
// Creating one of Azaman's own testing businesses, one per vertical.
//
// The business is made with the mark already on, unverified, with an audit row
// in the same transaction that names the admin who made it. It then gets a
// little starter content so every page of its vertical has something to show.
//
// Each belongs to a house account of its own (houseAccount), not to the admin:
// one account owns one business, and the database holds to that.
// An owner cannot order from, book with or write to their own business, so an
// admin who owned them could not try them as a customer. Nobody can sign in to
// a house account: its password is not a hash, so no password matches it, and
// its address cannot receive mail. An admin works in the businesses through the
// business portal (middleware/requirePermission authorizeAdminImpersonation).
//
// The content says plainly that it is a test: every name starts with "Test",
// the address says it is not a real place, and there are no reviews, ratings,
// phone numbers, photos of real things or customers. The pictures are drawings
// of our own (AZM-assets blender/m3b), kept on our website. Prices are round
// cedi figures; no money can be charged (middleware/testingBusinessMoney).
//
// A piece of content that cannot be made never undoes the business. It is
// named in the answer (`starter.missing`), so nothing is reported as made
// before it is, and the owner can add it in the business portal.
// =============================================================================

const crypto = require('node:crypto');
const logger = require('../src/config/logger');
const { audit } = require('../utils/audit');
const { isCategoryAvailable, unavailableMessage } = require('./businessCategoryAvailability');
const { rememberPicture } = require('./pictureInfo');
const { TestingBusinessError } = require('./testingBusiness');
const { findOwnedBusiness } = require('./ownedBusiness');
const { ROUTE, TRIP_DAYS, FARE_GHS, needsOf } = require('./testingBusinessUpkeep');


const VERTICALS = Object.freeze({
    EAT: Object.freeze({ category: 'FOOD_BEVERAGE', name: 'Azaman Eats' }),
    SHOP: Object.freeze({ category: 'RETAIL', name: 'Azaman Shop' }),
    STAY: Object.freeze({ category: 'HOSPITALITY', name: 'Azaman Stay' }),
    RIDE: Object.freeze({ category: 'LOGISTICS', name: 'Azaman Ride' }),
    FUEL: Object.freeze({ category: 'FUEL', name: 'Azaman Fuel' }),
});

/** The account a testing business belongs to. `turn` counts up when an earlier one still has a business that was taken down. */
const houseAccount = (vertical, turn = 1) => {
    const name = `${vertical.toLowerCase()}${turn > 1 ? turn : ''}`;
    return {
        username: `azaman.testing.${name}`,
        email: `testing-businesses-${name}@azaman.invalid`,
        displayName: `${VERTICALS[vertical].name} testing`,
        password: '!no-sign-in:azaman-testing-businesses',
    };
};

const ABOUT = 'A testing business run by Azaman to try the app. Nothing here is for sale and no money is taken.';
const ITEM_NOTE = 'A test item. Nothing is prepared, sold or delivered.';
const ALL_DAY = Object.freeze(Object.fromEntries(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].map((d) => [d, '00:00-23:59'])));

// name of the file, width, height, average colour (as services/pictureInfo has it)
const PICTURES_AT = 'https://azaman.tech/images/testing/';
const PICTURES = Object.freeze({
    'burger': { width: 900, height: 1000, color: '#EABCA2' },
    'candle': { width: 900, height: 820, color: '#D5CBE2' },
    'cover-eat': { width: 1400, height: 900, color: '#D6BA9D' },
    'cover-shop': { width: 1400, height: 900, color: '#C5B9CC' },
    'cover-stay': { width: 1400, height: 900, color: '#B4CCD0' },
    'garden-salad': { width: 900, height: 760, color: '#DAD291' },
    'grilled-chicken': { width: 900, height: 900, color: '#C1C6AB' },
    'headphones': { width: 900, height: 860, color: '#B5BEB4' },
    'ice-cream': { width: 900, height: 1120, color: '#C9CFDB' },
    'jollof': { width: 900, height: 1160, color: '#ECC391' },
    'lamp': { width: 900, height: 1200, color: '#C3CFD8' },
    'light-soup': { width: 900, height: 700, color: '#D0C6CA' },
    'mug': { width: 900, height: 780, color: '#D6BDB9' },
    'notebook': { width: 900, height: 1160, color: '#BAA7B3' },
    'pizza': { width: 900, height: 820, color: '#CFCEB2' },
    'room-double': { width: 1200, height: 900, color: '#C0BEA6' },
    'room-single': { width: 1200, height: 900, color: '#B9C4BE' },
    'room-suite': { width: 1200, height: 900, color: '#ABBCB0' },
    'sobolo': { width: 900, height: 1200, color: '#DFABAE' },
    't-shirt': { width: 900, height: 1080, color: '#C2C29A' },
    'tote-bag': { width: 900, height: 1040, color: '#CED6B8' },
    'water-bottle': { width: 900, height: 1200, color: '#D0CCA1' },
});
const pictureUrl = (name) => `${PICTURES_AT}${name}.webp`;

const MENUS = Object.freeze({
    EAT: [
        { section: 'Test mains', items: [
            { name: 'Test jollof', priceGhs: '40.00', preparationMins: 15, picture: 'jollof', subcategory: 'RICE_NOODLES' },
            { name: 'Test grilled chicken', priceGhs: '55.00', preparationMins: 20, picture: 'grilled-chicken', subcategory: 'GRILLS',
                modifierGroups: [{ name: 'Test extras', maxSelection: 2, options: [{ name: 'Test egg', priceDeltaGhs: '5.00' }, { name: 'Test plantain', priceDeltaGhs: '8.00' }] }] },
            { name: 'Test light soup', priceGhs: '35.00', preparationMins: 10, picture: 'light-soup', subcategory: 'LOCAL_DISHES' },
            { name: 'Test burger', priceGhs: '45.00', preparationMins: 12, picture: 'burger', subcategory: 'FAST_FOOD' },
            { name: 'Test pizza', priceGhs: '80.00', preparationMins: 20, picture: 'pizza', subcategory: 'FAST_FOOD' },
            { name: 'Test garden salad', priceGhs: '30.00', preparationMins: 5, picture: 'garden-salad', subcategory: 'VEGETARIAN' },
        ] },
        { section: 'Test drinks', items: [{ name: 'Test sobolo', priceGhs: '10.00', preparationMins: 2, picture: 'sobolo', subcategory: 'DRINKS' }] },
        { section: 'Test desserts', items: [{ name: 'Test ice cream', priceGhs: '15.00', preparationMins: 2, picture: 'ice-cream', subcategory: 'DESSERTS' }] },
    ],
    SHOP: [
        { section: 'Test shelf', items: [
            { name: 'Test T-shirt', priceGhs: '80.00', picture: 't-shirt', subcategory: 'CLOTHES' },
            { name: 'Test tote bag', priceGhs: '60.00', picture: 'tote-bag', subcategory: 'BAGS' },
            { name: 'Test notebook', priceGhs: '15.00', picture: 'notebook', subcategory: 'BOOKS_STATIONERY' },
            { name: 'Test water bottle', priceGhs: '45.00', picture: 'water-bottle', subcategory: 'KITCHEN' },
        ] },
        { section: 'Test home', items: [
            { name: 'Test mug', priceGhs: '35.00', picture: 'mug', subcategory: 'KITCHEN' },
            { name: 'Test lamp', priceGhs: '150.00', picture: 'lamp', subcategory: 'HOME_FURNITURE' },
            { name: 'Test candle', priceGhs: '25.00', picture: 'candle', subcategory: 'HOME_FURNITURE' },
            { name: 'Test headphones', priceGhs: '220.00', picture: 'headphones', subcategory: 'ELECTRONICS' },
        ] },
    ],
    STAY: [
        { section: 'Test room service', station: 'HOT', items: [
            { name: 'Test breakfast rice', priceGhs: '45.00', preparationMins: 15, picture: 'jollof', category: 'FOOD_BEVERAGE' },
            { name: 'Test club burger', priceGhs: '60.00', preparationMins: 15, picture: 'burger', category: 'FOOD_BEVERAGE' },
            { name: 'Test cold sobolo', priceGhs: '15.00', preparationMins: 2, picture: 'sobolo', category: 'FOOD_BEVERAGE' },
        ] },
    ],
    FUEL: [
        { section: 'Test station shop', items: [{ name: 'Test engine oil, 1 litre', priceGhs: '95.00' }] },
    ],
});

const COVERS = Object.freeze({ EAT: 'cover-eat', SHOP: 'cover-shop', STAY: 'cover-stay' });

const ROOMS = Object.freeze([
    { roomNumber: 'T101', roomType: 'STANDARD', floor: 1, capacity: 2, bedConfig: '1 QUEEN', basePriceGhs: '300.00', picture: 'room-single' },
    { roomNumber: 'T102', roomType: 'DELUXE', floor: 1, capacity: 2, bedConfig: '1 KING', basePriceGhs: '450.00', picture: 'room-double' },
    { roomNumber: 'T201', roomType: 'SUITE', floor: 2, capacity: 4, bedConfig: '2 QUEEN', basePriceGhs: '800.00', picture: 'room-suite' },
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
 * The account this testing business belongs to, made with it. A row with the
 * name that is not the house account (its password would let someone sign in)
 * is never given a business, and one that has a business is never given another.
 */
async function houseAccountId(tx, vertical, turn = 1) {
    const account = houseAccount(vertical, turn);
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('testing-business:house-account'))`;
    const found = await tx.user.findFirst({
        where: { OR: [{ username: account.username }, { email: account.email }] },
        select: { id: true, username: true, email: true, password: true, role: true },
    });
    if (found) {
        const ours = found.username === account.username && found.email === account.email
            && found.password === account.password && found.role === 'USER';
        if (!ours) throw new TestingBusinessError('The account that owns the testing businesses was changed, so nothing was made.', 409, 'TESTING_ACCOUNT_CHANGED');
        const has = await findOwnedBusiness(tx, found.id, { select: { id: true } });
        return has ? houseAccountId(tx, vertical, turn + 1) : found.id;
    }
    const { IdentityService } = require('./identity/identity.service');
    const made = await tx.user.create({
        data: { ...account, azamanId: await new IdentityService(tx).generateUniqueAzamanId(tx) },
        select: { id: true },
    });
    return made.id;
}

async function createProfile(prisma, { vertical, category, businessName, actor, ipAddress }) {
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
                userId: await houseAccountId(tx, vertical),
                bizId,
                businessName,
                category,
                isTesting: true,
                description: ABOUT,
                ...(COVERS[vertical] ? { coverPhotoUrl: pictureUrl(COVERS[vertical]) } : {}),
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
    for (const { section, station = null, items } of MENUS[vertical]) {
        const row = await prisma.catalogSection.create({
            data: { businessProfileId: business.id, name: section, displayOrder: order++, ...(station ? { station } : {}) },
            select: { id: true },
        });
        for (const { picture, ...item } of items) {
            const imageUrls = picture ? [pictureUrl(picture)] : [];
            // Its size first: the feed keeps the right space for it from the start.
            if (picture) await rememberPicture(prisma, imageUrls[0], PICTURES[picture]);
            await createProduct(prisma, { ...item, imageUrls, description: ITEM_NOTE, businessProfileId: business.id, catalogSectionId: row.id, priceActor });
        }
    }
}

/** For one made before its kind had a menu: only when it sells nothing yet. */
async function addMenuOnce(prisma, business, vertical) {
    if (await prisma.businessProduct.count({ where: { businessProfileId: business.id } })) return 0;
    await addCatalogue(prisma, business, vertical, { type: 'BUSINESS', id: String(business.userId) });
    return MENUS[vertical].reduce((sum, { items }) => sum + items.length, 0);
}

async function addRooms(prisma, business, location) {
    await prisma.hotelRoom.createMany({
        data: ROOMS.map(({ picture, ...room }) => ({
            ...room,
            imageUrls: [pictureUrl(picture)],
            businessProfileId: business.id,
            locationId: location ? location.id : null,
            basePriceUsdc: 0, // read everywhere as "no USDC price"
            amenities: ['AC', 'WIFI', 'TV'],
            notes: 'Test room',
        })),
    });
}

/** The van and its route. Its trips come with the upkeep, which keeps adding them. */
async function addVan(prisma, business) {
    const { saveVehicleSeatMap } = require('./transitSeatLayout');
    const vehicle = await prisma.transitVehicle.create({
        data: { businessProfileId: business.id, type: 'VAN', capacity: 16, licensePlate: 'TEST 01', driverName: 'Test driver' },
        select: { id: true },
    });
    await saveVehicleSeatMap(prisma, { vehicleId: vehicle.id, ...seatLayout() });
    await prisma.transitRouteTemplate.create({
        data: {
            businessProfileId: business.id, vehicleId: vehicle.id, name: ROUTE.routeName, origin: ROUTE.origin,
            destination: ROUTE.destination, typicalFareGhs: FARE_GHS, typicalDurationMins: 90, defaultDepartureTimes: ['08:00', '16:00'],
        },
    });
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
    const business = await createProfile(prisma, { vertical, category, businessName, actor, ipAddress });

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
    if (vertical === 'RIDE') await step('van', () => addVan(prisma, business));
    for (const [name, run] of needsOf(prisma, business, now)) await step(name, run);
    await step('storefront', () => publishStorefront(prisma, business));

    return { business, starter: { made, missing } };
}

module.exports = { VERTICALS, PICTURES, PICTURES_AT, TRIP_DAYS, houseAccount, addMenuOnce, listVerticals, createTestingBusiness, readRequest, seatLayout };
