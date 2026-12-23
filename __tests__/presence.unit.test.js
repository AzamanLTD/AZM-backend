/**
 * Presence without a database: the canonical beacon key (which must match the
 * app's beacon_key.dart rule for rule), the input parsing of a resolve, the
 * switch, and where the routes and permission keys are wired.
 * Query behaviour is proved on real PostgreSQL in presence.pg.test.js.
 */
const fs = require('fs');
const path = require('path');
const request = require('supertest');
const express = require('express');

jest.mock('../middleware/authMiddleware', () => ({
    protect: (req, _res, next) => { req.user = { id: 7 }; next(); },
    adminOnly: (_req, _res, next) => next(),
}));

const key = require('../services/presence/beaconKey');
const svc = require('../services/presence/presenceService');
const { isPresenceEnabled } = require('../services/presence/presenceFlag');

describe('canonical beacon key (mirrors lib/services/presence/beacon_key.dart)', () => {
    test('iBeacon: upper-case tag, 32 lower-case hex, decimal major/minor', () => {
        expect(key.canonicalBeaconKey('ibeacon:F7826DA6-4FA2-4E98-8024-BC5B71E0893E:100:007'))
            .toBe('IBEACON:f7826da64fa24e988024bc5b71e0893e:100:7');
        expect(key.canonicalBeaconKey('IBEACON:f7826da64fa24e988024bc5b71e0893e:0:65535'))
            .toBe('IBEACON:f7826da64fa24e988024bc5b71e0893e:0:65535');
    });

    test('Eddystone-UID: fixed-width lower-case hex', () => {
        expect(key.canonicalBeaconKey('eddystone_uid:EDD1EBEAC04E5DEFA017:0BDB87539B67'))
            .toBe('EDDYSTONE_UID:edd1ebeac04e5defa017:0bdb87539b67');
    });

    test('anything else is not a key we know', () => {
        for (const bad of [
            null, undefined, 42, '', 'IBEACON', 'IBEACON:abc:1:2',
            'IBEACON:f7826da64fa24e988024bc5b71e0893e:65536:1',
            'IBEACON:f7826da64fa24e988024bc5b71e0893e:-1:1',
            'IBEACON:f7826da64fa24e988024bc5b71e0893e:1',
            'EDDYSTONE_UID:edd1ebeac04e5defa01:0bdb87539b67',
            'EDDYSTONE_UID:edd1ebeac04e5defa017:0bdb87539b6g',
            'CUSTOM:abc', 'x'.repeat(200),
        ]) {
            expect(key.canonicalBeaconKey(bad)).toBeNull();
        }
    });

    test('registration refuses typos instead of silently stripping them', () => {
        expect(() => key.identifiersFromBody('IBEACON', { ibeaconUuid: 'f7826da6-4fa2-4e98-8024-bc5b71e0893z', major: 1, minor: 1 }))
            .toThrow(key.BeaconKeyError);
        expect(() => key.identifiersFromBody('IBEACON', { ibeaconUuid: 'f7826da64fa24e988024bc5b71e0893e', major: '1.5', minor: 1 }))
            .toThrow(/Major/);
        expect(() => key.identifiersFromBody('OTHER', {})).toThrow(/frameType/);
    });

    test('generated identifiers sit under the platform UUID and namespace', () => {
        const ib = key.generateIdentifiers('IBEACON');
        expect(ib.ibeaconUuid).toBe(key.platformUuid());
        expect(ib.major).toBeGreaterThan(0);
        expect(ib.major).toBeLessThan(65535);
        expect(key.canonicalBeaconKey(ib.beaconKey)).toBe(ib.beaconKey);
        const ed = key.generateIdentifiers('EDDYSTONE_UID');
        expect(ed.eddystoneNamespace).toBe(key.platformEddystoneNamespace());
        expect(ed.eddystoneNamespace).toMatch(/^[0-9a-f]{20}$/);
        expect(ed.eddystoneInstance).toMatch(/^[0-9a-f]{12}$/);
    });

    test('an environment can set its own platform UUID; a malformed one is ignored', () => {
        const before = process.env.PRESENCE_IBEACON_UUID;
        try {
            process.env.PRESENCE_IBEACON_UUID = '11111111-2222-3333-4444-555555555555';
            expect(key.platformUuid()).toBe('11111111222233334444555555555555');
            process.env.PRESENCE_IBEACON_UUID = 'nope';
            expect(key.platformUuid()).toMatch(/^[0-9a-f]{32}$/);
            expect(key.platformUuid()).not.toBe('nope');
        } finally {
            if (before === undefined) delete process.env.PRESENCE_IBEACON_UUID;
            else process.env.PRESENCE_IBEACON_UUID = before;
        }
    });
});

describe('resolve input', () => {
    const now = new Date('2026-12-07T12:00:00Z');
    const at = (msAgo) => new Date(now.getTime() - msAgo).toISOString();
    const K = 'IBEACON:f7826da64fa24e988024bc5b71e0893e:1:2';

    test('keeps fresh, known-shape observations; strongest per key wins', () => {
        const { observations, unknownShape } = svc.parseObservations([
            { beaconKey: K, rssiBucket: 'FAR', sampleCount: 9, observedAt: at(1000) },
            { beaconKey: K.toLowerCase(), rssiBucket: 'strong', sampleCount: 2, observedAt: at(2000) },
            { beaconKey: 'junk', rssiBucket: 'NEAR', sampleCount: 2, observedAt: at(1000) },
            { beaconKey: K, rssiBucket: 'LOUD', sampleCount: 2, observedAt: at(1000) },
        ], now);
        expect(observations).toEqual([{ beaconKey: K, bucket: 'STRONG', sampleCount: 2 }]);
        expect(unknownShape).toBe(2);
    });

    test('stale and future observations are not evidence of being here now', () => {
        const { observations } = svc.parseObservations([
            { beaconKey: K, rssiBucket: 'NEAR', sampleCount: 3, observedAt: at(6 * 60 * 1000) },
            { beaconKey: K, rssiBucket: 'NEAR', sampleCount: 3, observedAt: at(-5 * 60 * 1000) },
            { beaconKey: K, rssiBucket: 'NEAR', sampleCount: 3, observedAt: 'yesterday' },
        ], now);
        expect(observations).toEqual([]);
    });

    test('too many observations, or not a list, is refused', () => {
        expect(() => svc.parseObservations('x', now)).toThrow(svc.PresenceError);
        expect(() => svc.parseObservations(new Array(21).fill({}), now)).toThrow(/At most 20/);
        expect(svc.parseObservations(undefined, now).observations).toEqual([]);
    });

    test('gps must be real coordinates', () => {
        expect(svc.parseGps({ lat: 5.6, lng: -0.2, accuracyM: 12 })).toEqual({ lat: 5.6, lng: -0.2, accuracyM: 12 });
        expect(svc.parseGps(undefined)).toBeNull();
        expect(() => svc.parseGps({ lat: 95, lng: 0 })).toThrow(svc.PresenceError);
        expect(() => svc.parseGps({ lat: 5, lng: 0, accuracyM: -3 })).toThrow(svc.PresenceError);
    });

    test('distance is metres on the ground', () => {
        const d = svc.distanceMetres({ lat: 5.8, lng: -0.4 }, { lat: 5.80027, lng: -0.4 });
        expect(d).toBeGreaterThan(25);
        expect(d).toBeLessThan(35);
    });
});

describe('the switch', () => {
    test('reads the column with raw SQL and fails closed', async () => {
        expect(await isPresenceEnabled({ $queryRawUnsafe: async () => [{ enabled: true }] })).toBe(true);
        expect(await isPresenceEnabled({ $queryRawUnsafe: async () => [{ enabled: false }] })).toBe(false);
        expect(await isPresenceEnabled({ $queryRawUnsafe: async () => [] })).toBe(false);
        expect(await isPresenceEnabled({ $queryRawUnsafe: async () => { throw new Error('column does not exist'); } })).toBe(false);
    });

    test('while off, only status answers and nothing else is read', async () => {
        const touched = [];
        const prisma = new Proxy({ $queryRawUnsafe: async () => [{ enabled: false }] }, {
            get(target, prop) {
                if (prop in target) return target[prop];
                touched.push(prop);
                return new Proxy({}, { get: () => async () => { throw new Error(`read ${String(prop)}`); } });
            },
        });
        const app = express();
        app.use(express.json());
        app.set('prisma', prisma);
        app.use('/api/presence', require('../routes/presenceRoutes'));
        const status = await request(app).get('/api/presence/status');
        expect(status.body).toEqual({ success: true, enabled: false, consentVersion: 1 });
        const res = await request(app).post('/api/presence/resolve').send({ challengeId: 'a', nonce: 'b', observations: [] });
        expect(res.status).toBe(404);
        expect(res.body.code).toBe('PRESENCE_DISABLED');
        expect(touched.filter((p) => typeof p === 'string' && !p.startsWith('$') && p !== 'then')).toEqual([]);
    });
});

describe('wiring', () => {
    const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');

    test('the app routes and the business routes are mounted', () => {
        const index = read('src/routes/index.js');
        expect(index).toMatch(/app\.use\('\/api\/presence', generalLimiter, require\('\.\.\/\.\.\/routes\/presenceRoutes'\)\)/);
        // Business presence sits behind the Business OS readiness gate, which
        // installs its tables.
        const gate = index.indexOf("app.use('/api/business-os', generalLimiter, businessOSReadiness");
        const mount = index.indexOf("app.use('/api/business-os', require('../../routes/businessOSPresenceRoutes'))");
        expect(gate).toBeGreaterThan(-1);
        expect(mount).toBeGreaterThan(gate);
    });

    test('the installer that runs at boot installs the Presence DDL', () => {
        expect(read('infra/install-business-os-overlay.js')).toMatch(/require\('\.\/lib\/presenceDdl'\)\.PRESENCE_DDL/);
        const { PRESENCE_DDL } = require('../infra/lib/presenceDdl');
        const all = PRESENCE_DDL.join('\n');
        for (const t of ['PresenceBeacon', 'PresenceChallenge', 'PresenceSession', 'PresencePreference', 'PresenceEvent']) {
            expect(all).toContain(`CREATE TABLE "${t}"`);
        }
        expect(all).toContain('"presenceEnabled" BOOLEAN NOT NULL DEFAULT false');
        expect(all).toContain('WHERE "retiredAt" IS NULL');
        // Every statement asks the catalogue first.
        for (const stmt of PRESENCE_DDL) expect(stmt).toMatch(/IF (NOT EXISTS|to_regclass)/);
    });

    test('the switch is invisible to the Prisma client', () => {
        expect(read('prisma/schema.prisma')).toMatch(/presenceEnabled Boolean @default\(false\) @ignore/);
    });

    test('the permission keys exist and the right roles hold them by default', () => {
        const { ALL_KEYS, ROLE_TEMPLATES, EMPLOYEE_ROLE_TEMPLATES } = require('../config/permissionTemplates');
        expect(ALL_KEYS).toEqual(expect.arrayContaining(['presence.view', 'presence.beacons.manage']));
        expect(ROLE_TEMPLATES.GENERAL_MANAGER.permissions).toEqual(expect.arrayContaining(['presence.view', 'presence.beacons.manage']));
        expect(ROLE_TEMPLATES.BRANCH_MANAGER.permissions).toEqual(expect.arrayContaining(['presence.view', 'presence.beacons.manage']));
        expect(ROLE_TEMPLATES.FRONT_DESK.permissions).toContain('presence.view');
        expect(ROLE_TEMPLATES.FRONT_DESK.permissions).not.toContain('presence.beacons.manage');
        expect(EMPLOYEE_ROLE_TEMPLATES.WAITER.permissions).toContain('presence.view');
        expect(EMPLOYEE_ROLE_TEMPLATES.STAFF.permissions).not.toContain('presence.view');
    });
});

describe('device discovery without check-in', () => {
    const beaconKey = 'IBEACON:f7826da64fa24e988024bc5b71e0893e:1:2';
    const body = { challengeId: 'fb111111-2222-4333-8444-555555555555', nonce: 'sample-test-nonce-1234',
        observations: [{ beaconKey, rssiBucket: 'NEAR', sampleCount: 3, observedAt: new Date().toISOString() }] };
    function db() {
        return {
            presencePreference: { findUnique: async () => ({ nearbyDiscovery: true, consentVersion: 1 }) },
            presenceChallenge: { updateMany: jest.fn(async () => ({ count: 1 })) },
            presenceBeacon: { findMany: jest.fn(async () => [{ id:'b', beaconKey, location: {
                id:'branch', label:'East', isActive:true, businessProfile:{ id:'p', bizId:'BIZ-1', businessName:'Market', category:'RETAIL' },
            } }]), updateMany: jest.fn() },
        };
    }
    test('returns only observed branches and never opens a session', async () => {
        const prisma = db();
        const value = await svc.discover(prisma, 7, body);
        expect(value).toEqual({ candidates: [expect.objectContaining({ locationId: 'branch', bizId: 'BIZ-1' })] });
        expect(prisma.presenceBeacon.updateMany).toHaveBeenCalledTimes(1);
    });
    test('a single packet never falls back to a nearby place or booking', async () => {
        const prisma = db();
        expect(await svc.discover(prisma, 7, { ...body, observations:[{ ...body.observations[0], sampleCount:1 }] })).toEqual({ candidates: [] });
        expect(prisma.presenceBeacon.findMany).not.toHaveBeenCalled();
    });
    test('consent and a fresh challenge are required before lookup', async () => {
        const prisma = db();
        prisma.presenceChallenge.updateMany.mockResolvedValue({ count: 0 });
        await expect(svc.discover(prisma,7,body)).rejects.toMatchObject({ code:'CHALLENGE_INVALID' });
        prisma.presencePreference.findUnique = async () => null;
        await expect(svc.discover(prisma,7,body)).rejects.toMatchObject({ code:'CONSENT_REQUIRED' });
        expect(prisma.presenceBeacon.findMany).not.toHaveBeenCalled();
    });
});
