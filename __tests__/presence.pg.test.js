/**
 * Presence on real PostgreSQL, through the real routers.
 *
 * WHAT THIS PROVES
 *   • the switch: with GlobalSettings.presenceEnabled off, the app routes
 *     answer 404 PRESENCE_DISABLED (status still answers), business reads say
 *     enabled:false and business writes are refused, with nothing written;
 *   • consent: nothing is checked for a person who has not agreed;
 *   • the beacon registry: canonical keys, one live key across the platform,
 *     generated identifiers, rotation retiring the old identifiers at once,
 *     the frame CHECK, and that another business's location or beacon is out
 *     of reach; permissions are enforced per key;
 *   • challenge/resolve: one use, the issued nonce only, the same person;
 *     a beacon places a customer; with no beacon, an open tab, a checked-in
 *     stay or a clocked-in shift does, and then GPS near the location;
 *   • staff: an active employee resolving at their workplace gets a STAFF
 *     session with their shift; Present now lists staff on shift and only
 *     customers who chose to share;
 *   • ending, events and the off switch for discovery.
 */
const request = require('supertest');
const express = require('express');

jest.mock('../middleware/authMiddleware', () => ({
    protect: (req, res, next) => {
        if (!global.__PRESENCE_USER__) return res.status(401).json({ success: false });
        req.user = global.__PRESENCE_USER__;
        return next();
    },
    adminOnly: (_req, _res, next) => next(),
}));

const { PrismaClient } = require('@prisma/client');
const presenceRoutes = require('../routes/presenceRoutes');
const businessPresenceRoutes = require('../routes/businessOSPresenceRoutes');

const url = process.env.TEST_DATABASE_URL;
if (!url) console.warn('[presence.pg] TEST_DATABASE_URL not set — skipping.');
const run = url ? describe : describe.skip;

run('presence (real PostgreSQL)', () => {
    let db;
    let app;
    let seq = 0;
    let flagBefore = false;

    const NAME = 'PresencePg Biz';
    const USER = 'presencepg-user';
    const UUID = 'f7826da6-4fa2-4e98-8024-bc5b71e0893e';
    const UUID_HEX = 'f7826da64fa24e988024bc5b71e0893e';

    const as = (user) => { global.__PRESENCE_USER__ = user ? { id: user.id, username: user.username } : null; };
    const setFlag = (on) => db.$executeRawUnsafe(`UPDATE "GlobalSettings" SET "presenceEnabled" = ${on ? 'true' : 'false'}`);

    beforeAll(async () => {
        db = new PrismaClient();
        app = express();
        app.use(express.json());
        app.set('prisma', db);
        app.use('/api/presence', presenceRoutes);
        app.use('/api/business-os', businessPresenceRoutes);
        await db.globalSettings.upsert({ where: { id: 1 }, create: { id: 1 }, update: {} });
        const rows = await db.$queryRawUnsafe('SELECT "presenceEnabled" AS on FROM "GlobalSettings" WHERE id = 1');
        flagBefore = rows[0].on === true;
    });

    async function cleanup() {
        global.__PRESENCE_USER__ = null;
        const users = await db.user.findMany({ where: { username: { startsWith: USER } }, select: { id: true } });
        const userIds = users.map((u) => u.id);
        const profiles = await db.businessProfile.findMany({ where: { businessName: { startsWith: NAME } }, select: { id: true } });
        const ids = profiles.map((p) => p.id);
        await db.presenceSession.deleteMany({ where: { OR: [{ userId: { in: userIds } }, { businessProfileId: { in: ids } }] } });
        await db.presenceBeacon.deleteMany({ where: { businessProfileId: { in: ids } } });
        await db.presenceChallenge.deleteMany({ where: { userId: { in: userIds } } });
        await db.presenceEvent.deleteMany({ where: { userId: { in: userIds } } });
        await db.presencePreference.deleteMany({ where: { userId: { in: userIds } } });
        if (ids.length) {
            await db.shift.deleteMany({ where: { businessProfileId: { in: ids } } });
            await db.businessEmployee.deleteMany({ where: { businessProfileId: { in: ids } } });
            await db.dineInTab.deleteMany({ where: { businessProfileId: { in: ids } } });
            await db.reservation.deleteMany({ where: { businessProfileId: { in: ids } } });
            await db.businessLocation.deleteMany({ where: { businessProfileId: { in: ids } } });
            await db.auditLog.deleteMany({ where: { targetType: 'PRESENCE_BEACON' } });
        }
        await db.businessProfile.deleteMany({ where: { businessName: { startsWith: NAME } } });
        await db.user.deleteMany({ where: { username: { startsWith: USER } } });
    }

    beforeEach(async () => {
        await cleanup();
        await setFlag(true);
    });
    afterAll(async () => {
        await cleanup();
        await setFlag(flagBefore);
        await db.$disconnect();
    });

    async function seedUser(tag) {
        seq += 1;
        const stamp = `${Date.now()}-${seq}`;
        return db.user.create({
            data: {
                username: `${USER}-${tag}${stamp}`,
                email: `presencepg-${tag}${stamp}@t.test`,
                password: 'x',
                displayName: `Person ${tag}`,
                azamanId: `AZM-${String(610000000 + (Date.now() % 100000000) + seq).slice(-9)}`,
            },
        });
    }

    async function seedBusiness(category = 'FOOD_BEVERAGE', { lat = 5.55, lng = -0.18 } = {}) {
        seq += 1;
        const owner = await seedUser('o');
        const profile = await db.businessProfile.create({
            data: {
                userId: owner.id,
                businessName: `${NAME} ${Date.now()}-${seq}`,
                bizId: `BIZ-PRS-${seq}-${String(Date.now()).slice(-6)}`,
                category,
                kybStatus: 'VERIFIED',
                isVerified: true,
            },
        });
        const location = await db.businessLocation.create({
            data: { businessProfileId: profile.id, label: 'Osu', address: 'Accra', latitude: lat, longitude: lng, isPrimary: true },
        });
        return { owner, profile, location };
    }

    async function consent(user, extra = {}) {
        as(user);
        const res = await request(app).put('/api/presence/preferences')
            .send({ nearbyDiscovery: true, notifications: false, personalisation: false, shareWithVenue: false, consentVersion: 1, ...extra });
        expect(res.status).toBe(200);
        return res.body;
    }

    async function register(owner, body) {
        as(owner);
        return request(app).post('/api/business-os/presence/beacons').send(body);
    }

    async function check(user, { observations = [], gps } = {}) {
        as(user);
        const ch = await request(app).post('/api/presence/challenge').send({});
        expect(ch.status).toBe(200);
        const res = await request(app).post('/api/presence/resolve').send({
            challengeId: ch.body.challengeId,
            nonce: ch.body.nonce,
            observations,
            ...(gps ? { gps } : {}),
        });
        return { res, challenge: ch.body };
    }

    const seen = (beaconKey, rssiBucket = 'STRONG') => ({
        beaconKey, rssiBucket, sampleCount: 4, observedAt: new Date().toISOString(),
    });

    test('with the switch off nothing answers but status, and businesses are told plainly', async () => {
        const { owner, location } = await seedBusiness();
        const customer = await seedUser('c');
        await setFlag(false);

        as(customer);
        const status = await request(app).get('/api/presence/status');
        expect(status.status).toBe(200);
        expect(status.body).toMatchObject({ success: true, enabled: false, consentVersion: 1 });
        for (const [method, path] of [['post', '/challenge'], ['post', '/resolve'], ['get', '/me'], ['get', '/preferences'], ['put', '/preferences'], ['post', '/events'], ['post', '/end']]) {
            const res = await request(app)[method](`/api/presence${path}`).send({});
            expect(res.status).toBe(404);
            expect(res.body.code).toBe('PRESENCE_DISABLED');
        }

        as(owner);
        const list = await request(app).get('/api/business-os/presence/beacons');
        expect(list.status).toBe(200);
        expect(list.body).toMatchObject({ success: true, enabled: false, beacons: [] });
        const here = await request(app).get('/api/business-os/presence/present-now');
        expect(here.body).toMatchObject({ success: true, enabled: false, customers: [], staff: [] });
        const create = await register(owner, { locationId: location.id, label: 'Door', frameType: 'IBEACON', generate: true });
        expect(create.status).toBe(409);
        expect(create.body.code).toBe('PRESENCE_DISABLED');
        expect(await db.presenceBeacon.count({ where: { locationId: location.id } })).toBe(0);
    });

    test('nothing is checked until the person agrees, and the server stamps consent', async () => {
        const customer = await seedUser('c');
        as(customer);
        const before = await request(app).post('/api/presence/challenge').send({});
        expect(before.status).toBe(403);
        expect(before.body.code).toBe('CONSENT_REQUIRED');

        const noVersion = await request(app).put('/api/presence/preferences').send({ nearbyDiscovery: true });
        expect(noVersion.status).toBe(400);
        expect(noVersion.body.code).toBe('CONSENT_REQUIRED');

        const prefs = await consent(customer);
        expect(prefs).toMatchObject({ nearbyDiscovery: true, shareWithVenue: false, consentVersion: 1 });
        expect(typeof prefs.consentedAt).toBe('string');
        const read = await request(app).get('/api/presence/preferences');
        expect(read.body).toMatchObject({ nearbyDiscovery: true, consentVersion: 1, consentedAt: prefs.consentedAt });
    });

    test('the registry keeps one canonical live key across the platform', async () => {
        const a = await seedBusiness();
        const b = await seedBusiness('RETAIL');

        const ok = await register(a.owner, {
            locationId: a.location.id, label: 'Front door', frameType: 'IBEACON',
            ibeaconUuid: UUID.toUpperCase(), major: '100', minor: 7, zone: 'Entrance', floor: 'Ground',
        });
        expect(ok.status).toBe(201);
        expect(ok.body.beacon).toMatchObject({
            label: 'Front door', frameType: 'IBEACON', ibeaconUuid: UUID_HEX, major: 100, minor: 7,
            beaconKey: `IBEACON:${UUID_HEX}:100:7`, zone: 'Entrance', floor: 'Ground', isActive: true,
            lastSeenAt: null, locationLabel: 'Osu',
        });

        // The same key again, here or at another business: refused.
        const again = await register(a.owner, { locationId: a.location.id, label: 'Copy', frameType: 'IBEACON', ibeaconUuid: UUID, major: 100, minor: 7 });
        expect(again.status).toBe(409);
        expect(again.body.code).toBe('BEACON_KEY_TAKEN');
        const elsewhere = await register(b.owner, { locationId: b.location.id, label: 'Copy', frameType: 'IBEACON', ibeaconUuid: UUID_HEX, major: 100, minor: 7 });
        expect(elsewhere.status).toBe(409);

        // Another business's location is out of reach.
        const foreign = await register(b.owner, { locationId: a.location.id, label: 'Sneaky', frameType: 'IBEACON', generate: true });
        expect(foreign.status).toBe(404);
        expect(foreign.body.code).toBe('LOCATION_NOT_FOUND');

        // Malformed identifiers.
        for (const bad of [
            { ibeaconUuid: 'not-a-uuid', major: 1, minor: 1 },
            { ibeaconUuid: UUID, major: 70000, minor: 1 },
            { ibeaconUuid: UUID, major: -1, minor: 1 },
        ]) {
            const res = await register(a.owner, { locationId: a.location.id, label: 'Bad', frameType: 'IBEACON', ...bad });
            expect(res.status).toBe(400);
        }

        // Generated iBeacon and explicit Eddystone-UID.
        const gen = await register(a.owner, { locationId: a.location.id, label: 'Till', frameType: 'IBEACON', generate: true });
        expect(gen.status).toBe(201);
        expect(gen.body.beacon.beaconKey).toMatch(/^IBEACON:[0-9a-f]{32}:\d+:\d+$/);
        const ed = await register(a.owner, {
            locationId: a.location.id, label: 'Bar', frameType: 'EDDYSTONE_UID',
            eddystoneNamespace: 'EDD1EBEAC04E5DEFA017', eddystoneInstance: '0BDB87539B67',
        });
        expect(ed.status).toBe(201);
        expect(ed.body.beacon.beaconKey).toBe('EDDYSTONE_UID:edd1ebeac04e5defa017:0bdb87539b67');

        // b's owner sees none of a's beacons; a's owner sees three and the locations.
        as(b.owner);
        const bList = await request(app).get('/api/business-os/presence/beacons');
        expect(bList.body.beacons).toEqual([]);
        as(a.owner);
        const aList = await request(app).get(`/api/business-os/presence/beacons?locationId=${a.location.id}`);
        expect(aList.body.enabled).toBe(true);
        expect(aList.body.beacons).toHaveLength(3);
        expect(aList.body.locations).toEqual([{ id: a.location.id, label: 'Osu', isActive: true }]);
        expect(aList.body.platformIbeaconUuid).toMatch(/^[0-9a-f]{32}$/);

        // b cannot touch a's beacon.
        as(b.owner);
        const touch = await request(app).post(`/api/business-os/presence/beacons/${ok.body.beacon.id}/rotate`).send({});
        expect(touch.status).toBe(404);

        // The database holds the frame rule on its own.
        await expect(db.$executeRawUnsafe(
            `INSERT INTO "PresenceBeacon" ("id","businessProfileId","locationId","label","frameType","beaconKey","updatedAt")
             VALUES ('presencepg-bad', '${a.profile.id}', '${a.location.id}', 'x', 'IBEACON', 'IBEACON:x', now())`,
        )).rejects.toThrow(/ck_presencebeacon_frame/);
    });

    test('permissions: presence.view reads who is here, only presence.beacons.manage changes beacons', async () => {
        const { profile, location } = await seedBusiness();
        const viewer = await seedUser('v');
        const nobody = await seedUser('n');
        await db.businessEmployee.create({ data: { businessProfileId: profile.id, userId: viewer.id, role: 'STAFF', status: 'ACTIVE', permissions: ['presence.view'] } });
        await db.businessEmployee.create({ data: { businessProfileId: profile.id, userId: nobody.id, role: 'STAFF', status: 'ACTIVE', permissions: ['shifts.view'] } });

        as(viewer);
        expect((await request(app).get('/api/business-os/presence/present-now')).status).toBe(200);
        expect((await request(app).get('/api/business-os/presence/beacons')).status).toBe(403);
        expect((await register(viewer, { locationId: location.id, label: 'x', frameType: 'IBEACON', generate: true })).status).toBe(403);
        as(nobody);
        expect((await request(app).get('/api/business-os/presence/present-now')).status).toBe(403);
    });

    test('a beacon places a customer once per challenge, and only with the nonce that was issued', async () => {
        const { owner, location, profile } = await seedBusiness();
        const customer = await seedUser('c');
        const reg = await register(owner, { locationId: location.id, label: 'Door', frameType: 'IBEACON', ibeaconUuid: UUID, major: 1, minor: 2 });
        await consent(customer);

        // The app reports the key in another case and with hyphens: still a match.
        const { res, challenge } = await check(customer, { observations: [seen(`ibeacon:${UUID.toUpperCase()}:1:2`, 'NEAR')] });
        expect(res.status).toBe(200);
        expect(res.body.candidates).toHaveLength(1);
        expect(res.body.candidates[0]).toMatchObject({
            locationId: location.id, businessId: profile.id, bizId: profile.bizId, branchName: 'Osu',
            matchedBy: 'BEACON', proximityHint: 'Nearby', storefrontMode: 'CATALOGUE_AND_PAYMENT',
            storefrontRoute: `/business/${profile.bizId}`, gpsCorroboration: false, category: 'FOOD_BEVERAGE',
        });
        expect(typeof res.body.presenceToken).toBe('string');
        expect(res.body.session).toMatchObject({
            role: 'CUSTOMER', method: 'BEACON', signal: 'BEACON', locationId: location.id, staff: null,
        });
        expect(res.body.session.actions.map((x) => x.type)).toEqual(['MENU', 'PAY']);
        const stored = await db.presenceSession.findUnique({ where: { id: res.body.session.id } });
        expect(stored.tokenHash).not.toBe(res.body.presenceToken);
        expect(stored.tokenHash).toHaveLength(64);
        const beacon = await db.presenceBeacon.findUnique({ where: { id: reg.body.beacon.id } });
        expect(beacon.lastSeenAt).not.toBeNull();

        // The same challenge twice: refused.
        const replay = await request(app).post('/api/presence/resolve').send({ challengeId: challenge.challengeId, nonce: challenge.nonce, observations: [] });
        expect(replay.status).toBe(409);
        expect(replay.body.code).toBe('CHALLENGE_INVALID');

        // A wrong nonce, and someone else's challenge: refused, and the
        // challenge is not spent by the failed try.
        const ch = await request(app).post('/api/presence/challenge').send({});
        const wrong = await request(app).post('/api/presence/resolve').send({ challengeId: ch.body.challengeId, nonce: 'x'.repeat(43), observations: [] });
        expect(wrong.status).toBe(409);
        const other = await seedUser('x');
        await consent(other);
        const stolen = await request(app).post('/api/presence/resolve').send({ challengeId: ch.body.challengeId, nonce: ch.body.nonce, observations: [] });
        expect(stolen.status).toBe(409);
        as(customer);
        const fine = await request(app).post('/api/presence/resolve').send({ challengeId: ch.body.challengeId, nonce: ch.body.nonce, observations: [seen(`IBEACON:${UUID_HEX}:1:2`)] });
        expect(fine.status).toBe(200);
        // Same place, same role: the session is refreshed, not duplicated.
        expect(fine.body.session.id).toBe(res.body.session.id);

        const me = await request(app).get('/api/presence/me');
        expect(me.body).toMatchObject({ success: true, enabled: true, session: { id: res.body.session.id } });
    });

    test('rotating retires the old identifiers at once', async () => {
        const { owner, location } = await seedBusiness();
        const customer = await seedUser('c');
        const reg = await register(owner, { locationId: location.id, label: 'Door', frameType: 'IBEACON', ibeaconUuid: UUID, major: 5, minor: 5 });
        as(owner);
        const rot = await request(app).post(`/api/business-os/presence/beacons/${reg.body.beacon.id}/rotate`).send({});
        expect(rot.status).toBe(200);
        expect(rot.body.retiredId).toBe(reg.body.beacon.id);
        expect(rot.body.beacon).toMatchObject({ label: 'Door', rotatedFromId: reg.body.beacon.id, isActive: true });
        expect(rot.body.beacon.beaconKey).not.toBe(reg.body.beacon.beaconKey);

        await consent(customer);
        const old = await check(customer, { observations: [seen(reg.body.beacon.beaconKey)] });
        expect(old.res.body.candidates).toEqual([]);
        expect(old.res.body.session).toBeNull();
        const fresh = await check(customer, { observations: [seen(rot.body.beacon.beaconKey)] });
        expect(fresh.res.body.candidates[0].locationId).toBe(location.id);

        // A retired key may be registered again (here, by the same business).
        const back = await register(owner, { locationId: location.id, label: 'Old door', frameType: 'IBEACON', ibeaconUuid: UUID, major: 5, minor: 5 });
        expect(back.status).toBe(201);

        // Retire, and edit.
        as(owner);
        const patch = await request(app).patch(`/api/business-os/presence/beacons/${back.body.beacon.id}`).send({ label: 'Side door', isActive: false });
        expect(patch.body.beacon).toMatchObject({ label: 'Side door', isActive: false });
        const paused = await check(customer, { observations: [seen(back.body.beacon.beaconKey)] });
        expect(paused.res.body.candidates).toEqual([]);
        as(owner);
        const del = await request(app).delete(`/api/business-os/presence/beacons/${back.body.beacon.id}`);
        expect(del.body).toMatchObject({ success: true, retiredId: back.body.beacon.id });
        const audits = await db.auditLog.count({ where: { targetType: 'PRESENCE_BEACON', action: { in: ['PRESENCE_BEACON_REGISTERED', 'PRESENCE_BEACON_ROTATED', 'PRESENCE_BEACON_RETIRED'] } } });
        expect(audits).toBeGreaterThanOrEqual(4);
    });

    test('without a beacon: an open tab or a checked-in stay places a customer, then GPS near the location', async () => {
        const eat = await seedBusiness('FOOD_BEVERAGE', { lat: 5.6, lng: -0.2 });
        const stay = await seedBusiness('HOSPITALITY', { lat: 5.7, lng: -0.3 });
        const near = await seedBusiness('RETAIL', { lat: 5.8, lng: -0.4 });
        const customer = await seedUser('c');
        await consent(customer);

        // Nothing at all.
        const none = await check(customer, { observations: [] });
        expect(none.res.body).toMatchObject({ candidates: [], session: null, presenceToken: null });

        // GPS within 75 m of the retail location (about 30 m north).
        const gps = await check(customer, { gps: { lat: 5.80027, lng: -0.4, accuracyM: 20 } });
        expect(gps.res.body.session).toMatchObject({ method: 'GPS', signal: 'GPS', locationId: near.location.id });
        expect(gps.res.body.candidates[0]).toMatchObject({ matchedBy: 'GPS', gpsCorroboration: true });
        // A poor fix, or too far: nothing.
        expect((await check(customer, { gps: { lat: 5.80027, lng: -0.4, accuracyM: 500 } })).res.body.session).toBeNull();
        expect((await check(customer, { gps: { lat: 5.802, lng: -0.4, accuracyM: 10 } })).res.body.session).toBeNull();

        // A checked-in stay.
        const now = Date.now();
        const reservation = await db.reservation.create({
            data: {
                reservationRef: `RES-PRS${String(now).slice(-6)}`, amountUsdc: 10,
                businessProfileId: stay.profile.id, locationId: stay.location.id, customerId: customer.id,
                status: 'CHECKED_IN', startDatetime: new Date(now - 3600e3), endDatetime: new Date(now + 86400e3),
                checkedInAt: new Date(now - 3600e3),
            },
        });
        const staying = await check(customer, { gps: { lat: 5.80027, lng: -0.4, accuracyM: 20 } });
        expect(staying.res.body.session).toMatchObject({ method: 'VENUE_SIGNAL', signal: 'STAY_CHECKIN', locationId: stay.location.id });
        expect(staying.res.body.session.actions).toEqual(expect.arrayContaining([{ type: 'STAY', label: 'Your stay', reservationId: reservation.id }]));
        await db.reservation.update({ where: { id: reservation.id }, data: { status: 'CHECKED_OUT' } });

        // An open tab, and the earlier session ends: one place at a time.
        const tab = await db.dineInTab.create({ data: { businessProfileId: eat.profile.id, locationId: eat.location.id, customerId: customer.id, status: 'OPEN' } });
        const eating = await check(customer);
        expect(eating.res.body.session).toMatchObject({ signal: 'DINE_IN_TAB', locationId: eat.location.id });
        expect(eating.res.body.session.actions).toEqual([
            { type: 'MENU', label: 'See the menu', bizId: eat.profile.bizId },
            { type: 'TAB', label: 'Your table', tabId: tab.id },
        ]);
        const open = await db.presenceSession.count({ where: { userId: customer.id, endedAt: null } });
        expect(open).toBe(1);
    });

    test('staff are placed at their workplace and Present now shows them and only sharing customers', async () => {
        const { owner, profile, location } = await seedBusiness();
        const worker = await seedUser('w');
        const onShiftOnly = await seedUser('s');
        const quiet = await seedUser('q');
        const sharing = await seedUser('h');
        const employee = await db.businessEmployee.create({ data: { businessProfileId: profile.id, userId: worker.id, role: 'WAITER', title: 'Floor', status: 'ACTIVE', permissions: [] } });
        const shiftEmployee = await db.businessEmployee.create({ data: { businessProfileId: profile.id, userId: onShiftOnly.id, role: 'CHEF', status: 'ACTIVE', permissions: [] } });
        const now = Date.now();
        const shift = await db.shift.create({
            data: {
                businessProfileId: profile.id, employeeId: employee.id, userId: worker.id, locationId: location.id,
                shiftDate: new Date(now), startTime: new Date(now - 3600e3), endTime: new Date(now + 3600e3),
                status: 'CLOCKED_IN', clockInTime: new Date(now - 3600e3),
            },
        });
        await db.shift.create({
            data: {
                businessProfileId: profile.id, employeeId: shiftEmployee.id, userId: onShiftOnly.id, locationId: null,
                shiftDate: new Date(now), startTime: new Date(now - 3600e3), endTime: new Date(now + 3600e3),
                status: 'CLOCKED_IN', clockInTime: new Date(now - 1800e3),
            },
        });
        const reg = await register(owner, { locationId: location.id, label: 'Door', frameType: 'IBEACON', ibeaconUuid: UUID, major: 9, minor: 9 });

        // The waiter at the beacon: STAFF, on shift.
        await consent(worker);
        const atWork = await check(worker, { observations: [seen(reg.body.beacon.beaconKey)] });
        expect(atWork.res.body.session).toMatchObject({
            role: 'STAFF', method: 'BEACON', locationId: location.id, actions: [],
            staff: { employeeId: employee.id, role: 'WAITER', title: 'Floor', onShift: true, shiftId: shift.id },
        });
        // With no beacon, the clocked-in shift alone places them.
        const shiftOnly = await check(worker);
        expect(shiftOnly.res.body.session).toMatchObject({ role: 'STAFF', signal: 'SHIFT', locationId: location.id });

        // Two customers at the beacon; only one shares.
        await consent(quiet);
        await check(quiet, { observations: [seen(reg.body.beacon.beaconKey)] });
        await consent(sharing, { shareWithVenue: true });
        const shared = await check(sharing, { observations: [seen(reg.body.beacon.beaconKey)] });
        expect(shared.res.body.session.role).toBe('CUSTOMER');

        // The owner resolving at their own business is staff too.
        await consent(owner);
        const ownerHere = await check(owner, { observations: [seen(reg.body.beacon.beaconKey)] });
        expect(ownerHere.res.body.session).toMatchObject({ role: 'STAFF', staff: { role: 'OWNER', employeeId: null } });

        as(owner);
        const here = await request(app).get(`/api/business-os/presence/present-now?locationId=${location.id}`);
        expect(here.status).toBe(200);
        expect(here.body.enabled).toBe(true);
        expect(here.body.customers).toEqual([expect.objectContaining({
            userId: sharing.id, displayName: 'Person h', locationId: location.id, locationLabel: 'Osu', method: 'BEACON',
        })]);
        expect(here.body.counts).toEqual({ customers: 1, staff: 3 });
        const byUser = Object.fromEntries(here.body.staff.map((s) => [s.userId, s]));
        expect(byUser[worker.id]).toMatchObject({ employeeId: employee.id, onShift: true, viaPresence: true, role: 'WAITER' });
        expect(byUser[onShiftOnly.id]).toMatchObject({ employeeId: shiftEmployee.id, onShift: true, viaPresence: false, role: 'CHEF' });
        expect(byUser[owner.id]).toMatchObject({ role: 'OWNER', viaPresence: true, onShift: false });

        // An employee whose employment ended is neither placed as staff nor listed.
        await db.businessEmployee.update({ where: { id: employee.id }, data: { status: 'TERMINATED' } });
        const after = await request(app).get('/api/business-os/presence/present-now');
        expect(after.body.staff.map((s) => s.userId)).not.toContain(worker.id);
    });

    test('ending, events, and switching discovery off', async () => {
        const { owner, location } = await seedBusiness();
        const customer = await seedUser('c');
        const reg = await register(owner, { locationId: location.id, label: 'Door', frameType: 'IBEACON', ibeaconUuid: UUID, major: 3, minor: 4 });
        await consent(customer);
        await check(customer, { observations: [seen(reg.body.beacon.beaconKey)] });

        const end = await request(app).post('/api/presence/end').send({});
        expect(end.body).toMatchObject({ success: true, ended: 1 });
        expect((await request(app).get('/api/presence/me')).body.session).toBeNull();

        const events = {
            events: [
                { eventType: 'STOREFRONT_CANDIDATE_SHOWN', occurredAt: new Date(Date.now() - 1000).toISOString(), locationId: location.id },
                { eventType: 'UNKNOWN_BEACON_OBSERVED', occurredAt: new Date(Date.now() - 2000).toISOString() },
            ],
        };
        const first = await request(app).post('/api/presence/events').send(events);
        expect(first.body).toMatchObject({ success: true, accepted: 2, duplicates: 0 });
        const retry = await request(app).post('/api/presence/events').send(events);
        expect(retry.body).toMatchObject({ success: true, accepted: 0, duplicates: 2 });
        const bad = await request(app).post('/api/presence/events').send({ events: [{ eventType: 'MADE_UP', occurredAt: new Date().toISOString() }] });
        expect(bad.status).toBe(400);

        await check(customer, { observations: [seen(reg.body.beacon.beaconKey)] });
        const off = await request(app).put('/api/presence/preferences').send({ nearbyDiscovery: false });
        expect(off.status).toBe(200);
        expect(await db.presenceSession.count({ where: { userId: customer.id, endedAt: null } })).toBe(0);
        const blocked = await request(app).post('/api/presence/challenge').send({});
        expect(blocked.body.code).toBe('CONSENT_REQUIRED');
    });
});
