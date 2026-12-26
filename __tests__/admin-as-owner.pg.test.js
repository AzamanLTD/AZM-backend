/**
 * Azaman's team runs the five testing businesses from the administrator's own
 * account in the business portal. Everything the owner of such a business can
 * open or do, the administrator who has it open can too: every door is knocked
 * on twice, once by the account that owns the business and once by the
 * administrator, and the two answers are of the same kind.
 *
 * Runs with DOORS_DATABASE_URL (a throwaway database whose name holds "doors").
 */
jest.mock('../src/config/logger', () => {
    const quiet = { info() {}, warn() {}, error() {}, debug() {}, child: () => quiet };
    return quiet;
});
jest.mock('uuid', () => ({ v4: () => require('node:crypto').randomUUID() }));

const suite = process.env.DOORS_DATABASE_URL ? describe : describe.skip;
const ENDS_IT = /logout|account-deletion|users\/delete|revoke|sign-out|DELETE \/api\/users|\/pin\b|password|2fa|suspend|clock|setup-profile/i;
/** Doors that are not the business's own: the person's account, the platform, other companies' calls. */
const NOT_THE_BUSINESS = /^\S+ \/(api\/(admin|auth|security|users|friends|chat|wallet|susu|webhooks?|governance|internal|onboarding|kyc|war-room|support-desk|early-access|changelog|fraud|qr|multi-currency|azm-economy|system)\b|\S*\/(admin|webhook)\b|webhook)/;

/** Where two answers first part, as a path; times of day and the reader's own name are left out. */
const VARIES = /At$|timestamp|^now$|generated|lastSync|^ageMs$|token|expires|serverTime|^from$|^to$/i;
const partsAt = (a, b, at = '') => {
    if (a === b) return null;
    if (a && b && typeof a === 'object' && typeof b === 'object') {
        for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
            const found = VARIES.test(key) ? null : partsAt(a[key], b[key], `${at}.${key}`);
            if (found) return found;
        }
        return null;
    }
    return `${at} ${JSON.stringify(a)?.slice(0, 50)} / ${JSON.stringify(b)?.slice(0, 50)}`;
};
const read = (text) => { try { return JSON.parse(text); } catch { return null; } };

suite('an administrator in a testing business', () => {
    test('is answered as its owner is, at every door', async () => {
        const jwt = require('jsonwebtoken');
        const { PrismaClient } = require('@prisma/client');
        const { openEveryDoor, fill } = require('./helpers/everyDoor');
        const { createTestingBusiness } = require('../services/testingBusinessStarter');
        process.env.JWT_SECRET ||= 'admin-as-owner';
        const db = new PrismaClient({ datasources: { db: { url: process.env.DOORS_DATABASE_URL } } });
        expect((await db.$queryRaw`SELECT current_database() AS name`)[0].name).toMatch(/doors/);

        await require('../infra/lib/storeCatalogueRows').ensureStoreCatalogue(db);
        const stamp = Date.now().toString(36);
        const admin = await db.user.create({ data: { username: `runner${stamp}`, email: `runner-${stamp}@example.com`, password: 'x', role: 'ADMIN', kycStatus: 'VERIFIED' } });
        const signIn = async (id) => {
            const { tokenVersion, role, username } = await db.user.findUniqueOrThrow({ where: { id } });
            return jwt.sign({ id, username, role, tokenVersion }, process.env.JWT_SECRET);
        };
        const house = await openEveryDoor(db);
        const different = [];
        const broken = [];
        const told = []; // the same page, telling the two of them different things
        for (const vertical of ['EAT', 'SHOP', 'STAY', 'RIDE', 'FUEL']) {
            const { business, starter } = await createTestingBusiness(db, { body: { vertical, businessName: `Runner ${vertical} ${stamp}` }, actor: admin });
            expect(starter.missing).toEqual([]);
            const full = await db.businessProfile.findUniqueOrThrow({
                where: { id: business.id },
                include: { products: { take: 1 }, locations: { take: 1, include: { tables: { take: 1 } } }, hotelRooms: { take: 1 }, transitTrips: { take: 1 }, transitVehicles: { take: 1 } },
            });
            const [product, location, room, trip, vehicle] = [full.products, full.locations, full.hotelRooms, full.transitTrips, full.transitVehicles].map((rows) => rows[0]?.id || 'none');
            const ids = {
                businessId: full.id, businessProfileId: full.id, bizId: full.bizId, productId: product, locationId: location,
                tableId: full.locations[0]?.tables?.[0]?.id || 'none', roomId: room, hotelRoomId: room, tripId: trip, vehicleId: vehicle,
            };
            const owner = await signIn(full.userId);
            const runner = await signIn(admin.id);
            const asked = `?${new URLSearchParams({ businessProfileId: full.id, businessId: full.id })}`;
            for (const { method, path } of house.doors) {
                const door = `${method} ${path}`;
                if (ENDS_IT.test(door) || NOT_THE_BUSINESS.test(door)) continue;
                const address = fill(path, /business-?\w*\/:id/.test(path) ? full.id : 'none', ids) + (method === 'GET' ? asked : '');
                const send = (token, headers) => house.knock(method, address, { token, headers, body: method === 'GET' ? undefined : {} });
                const theirs = await send(owner, { 'x-azaman-business': full.id });
                const ours = await send(runner, { 'x-admin-business-id': full.id });
                const kind = ({ status }) => (status === 0 || status >= 500 ? 'broken' : status === 401 || status === 403 ? 'refused' : 'open');
                const apart = method === 'GET' && theirs.status === 200 && ours.status === 200 && partsAt(read(theirs.body), read(ours.body));
                if (apart) told.push(`${vertical} ${door}: ${apart}`);
                if (kind(ours) === 'broken') broken.push(`${vertical} ${door} ${ours.status} ${ours.body.slice(0, 110)}`);
                else if (kind(ours) !== kind(theirs) && kind(theirs) !== 'broken') different.push(`${vertical} ${door}: owner ${theirs.status}, administrator ${ours.status} ${ours.body.slice(0, 110)}`);
            }
        }
        await house.close();
        await db.$disconnect();
        if (process.env.OUT) require('node:fs').writeFileSync(process.env.OUT, [...different, '--- told', ...told, '--- broken', ...broken].join('\n'));
        expect({ different, broken }).toEqual({ different: [], broken: [] });
    }, 1800000);
});
