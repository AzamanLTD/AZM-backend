// GPS is optional on an outlet (13 Dec 2026): the schema, the validators and
// every consumer that reads coordinates.
const fs = require('fs');
const path = require('path');
const svc = require('../services/businessLocationService');
const presence = require('../services/presence/presenceService');

describe('schema', () => {
    test('latitude and longitude are optional on BusinessLocation, and the migration drops NOT NULL', () => {
        const schema = fs.readFileSync(path.join(__dirname, '..', 'prisma', 'schema.prisma'), 'utf8');
        const block = /model BusinessLocation \{[\s\S]*?\n\}/.exec(schema)[0];
        expect(block).toMatch(/latitude\s+Decimal\?/);
        expect(block).toMatch(/longitude\s+Decimal\?/);
        const sql = fs.readFileSync(path.join(__dirname, '..', 'prisma', 'migrations', '20261213120000_access_model_foundation', 'migration.sql'), 'utf8');
        expect(sql).toMatch(/ALTER COLUMN "latitude" DROP NOT NULL/);
        expect(sql).toMatch(/ALTER COLUMN "longitude" DROP NOT NULL/);
    });
});

describe('parseCoordinates', () => {
    test('both numbers are kept; both empty means none', () => {
        expect(svc.parseCoordinates('5.6', '-0.18')).toEqual({ latitude: 5.6, longitude: -0.18 });
        expect(svc.parseCoordinates(undefined, undefined)).toEqual({ latitude: null, longitude: null });
        expect(svc.parseCoordinates(null, '')).toEqual({ latitude: null, longitude: null });
    });
    test('a half pair, out-of-range and non-numbers are refused', () => {
        expect(() => svc.parseCoordinates('5.6', undefined)).toThrow(/both latitude and longitude/);
        expect(() => svc.parseCoordinates('91', '0')).toThrow('Invalid latitude.');
        expect(() => svc.parseCoordinates('0', '181')).toThrow('Invalid longitude.');
        expect(() => svc.parseCoordinates('abc', '0')).toThrow('Invalid latitude.');
    });
    test('zero is a real coordinate, not "empty"', () => {
        expect(svc.parseCoordinates(0, 0)).toEqual({ latitude: 0, longitude: 0 });
    });
});

describe('createLocation and updateLocation', () => {
    const tx = () => {
        const created = [];
        const client = {
            created,
            businessLocation: {
                count: jest.fn(async () => 0),
                create: jest.fn(async ({ data }) => { created.push(data); return { id: 'loc-1', ...data }; }),
                findFirst: jest.fn(async () => ({ id: 'loc-1', businessProfileId: 'biz-a' })),
                update: jest.fn(async ({ data }) => ({ id: 'loc-1', ...data })),
                updateMany: jest.fn(),
            },
        };
        client.$transaction = async (fn) => fn(client);
        return client;
    };

    test('an outlet can be created without coordinates', async () => {
        const prisma = tx();
        const loc = await svc.createLocation(prisma, { businessProfileId: 'biz-a', label: 'Route office', address: 'Kumasi' });
        expect(loc.latitude).toBeNull();
        expect(loc.longitude).toBeNull();
    });

    test('and with them, as before', async () => {
        const prisma = tx();
        const loc = await svc.createLocation(prisma, { businessProfileId: 'biz-a', label: 'Osu', address: 'x', latitude: '5.55', longitude: '-0.18' });
        expect(loc).toMatchObject({ latitude: 5.55, longitude: -0.18 });
    });

    test('an update can clear or set the pair, but not half of it', async () => {
        const prisma = tx();
        const cleared = await svc.updateLocation(prisma, { businessProfileId: 'biz-a', locationId: 'loc-1', updates: { latitude: null, longitude: null } });
        expect(cleared).toMatchObject({ latitude: null, longitude: null });
        await expect(svc.updateLocation(prisma, { businessProfileId: 'biz-a', locationId: 'loc-1', updates: { latitude: 5 } }))
            .rejects.toThrow(/both latitude and longitude/);
        const set = await svc.updateLocation(prisma, { businessProfileId: 'biz-a', locationId: 'loc-1', updates: { latitude: '6.1', longitude: '1.2' } });
        expect(set).toMatchObject({ latitude: 6.1, longitude: 1.2 });
    });
});

describe('consumers tolerate null coordinates', () => {
    test('nearby search skips outlets without GPS and sorts the rest', async () => {
        const rows = [
            { id: 'a', latitude: null, longitude: null, businessProfile: {} },
            { id: 'b', latitude: '5.61', longitude: '-0.19', businessProfile: {} },
            { id: 'c', latitude: '5.60', longitude: '-0.18', businessProfile: {} },
        ];
        const prisma = { businessLocation: { findMany: jest.fn(async () => rows) } };
        const out = await svc.searchNearby(prisma, { lat: 5.6, lng: -0.18, radiusKm: 10 });
        expect(out.locations.map((l) => l.id)).toEqual(['c', 'b']);
        // The database range filter itself never matches a null.
        expect(prisma.businessLocation.findMany.mock.calls[0][0].where.latitude).toHaveProperty('gte');
    });

    test('public locations pass null coordinates through as null', async () => {
        const prisma = { businessLocation: { findMany: jest.fn(async () => [{ id: 'a', latitude: null, longitude: null, hoursExceptions: [] }]) } };
        const out = await svc.getPublicLocations(prisma, { businessProfileId: 'biz-a' });
        expect(out[0]).toMatchObject({ latitude: null, longitude: null, upcomingHoursExceptions: [] });
    });

    test('presence: an outlet without GPS yields no point (never 0,0)', () => {
        expect(presence.locationPoint({ latitude: null, longitude: null })).toBeNull();
        expect(presence.locationPoint({ latitude: '5.6', longitude: null })).toBeNull();
        expect(presence.locationPoint({ latitude: '5.6', longitude: '-0.18' })).toEqual({ lat: 5.6, lng: -0.18 });
        expect(presence.locationPoint({ latitude: 0, longitude: 0 })).toEqual({ lat: 0, lng: 0 });
    });
});
