/**
 * Table QR dine-in on real PostgreSQL, through the real routers.
 *
 * WHAT THIS PROVES
 *   • staff read a table's QR payload (https://azaman.tech/t/<token>), issued on
 *     first read, and rotating it retires the printed code at once;
 *   • a customer who scans it opens a cedi tab at that table, marked
 *     openedVia 'TABLE_QR', answered in the GET /tabs/:tabId shape; scanning
 *     again (or tapping twice at once) returns the same tab;
 *   • the refusals: unknown code, table QR ordering off, someone else at the
 *     table;
 *   • the customer orders to that tab in cedis, staff see it in GET /tabs and
 *     send it to the kitchen;
 *   • the database refuses a TABLE_QR tab without a table, and the owner's
 *     switches default to off.
 * And, on the shape production has before this change, the installer DDL
 * (infra/lib/tableScanDdl.js) adds the columns, index and CHECK, keeps the
 * existing rows, and changes nothing and locks nothing when run again.
 */
const request = require('supertest');
const express = require('express');

jest.mock('../middleware/authMiddleware', () => ({
    protect: (req, _res, next) => { req.user = global.__TABLE_QR_USER__; next(); },
    adminOnly: (_req, _res, next) => next(),
}));
jest.mock('../middleware/banGuardMiddleware', () => {
    const actual = jest.requireActual('../middleware/banGuardMiddleware');
    return { ...actual, protectActive: (_req, _res, next) => next() };
});
jest.mock('../middleware/requireKyc', () => ({ requireKyc: () => (_req, _res, next) => next() }));
jest.mock('../middleware/require2FA', () => ({ require2FA: () => (_req, _res, next) => next() }));

const { PrismaClient } = require('@prisma/client');
const { TABLE_SCAN_DDL } = require('../infra/lib/tableScanDdl');

const url = process.env.TEST_DATABASE_URL;
if (!url) console.warn('[dine-in-table-qr-join] TEST_DATABASE_URL not set — skipping.');
const run = url ? describe : describe.skip;

run('table QR dine-in (real PostgreSQL)', () => {
    const dineInRoutes = require('../routes/dineInRoutes');
    const businessOSRoutes = require('../routes/businessOSRoutes');
    const priceService = require('../services/businessPriceService');

    let db;
    let app;
    let seq = 0;

    const NAME = 'TableQr Test';
    const USER = 'tableqr-user';
    const asUser = (user) => { global.__TABLE_QR_USER__ = user ? { id: user.id } : null; };

    beforeAll(() => {
        db = new PrismaClient();
        app = express();
        app.use(express.json());
        app.set('prisma', db);
        app.use('/api/dine-in', dineInRoutes);
        app.use('/api/business-os', businessOSRoutes);
    });

    async function cleanup() {
        global.__TABLE_QR_USER__ = null;
        const profiles = await db.businessProfile.findMany({ where: { businessName: { startsWith: NAME } }, select: { id: true } });
        const ids = profiles.map((p) => p.id);
        if (ids.length) {
            await db.kitchenOrder.deleteMany({ where: { businessProfileId: { in: ids } } });
            await db.dineInTab.deleteMany({ where: { businessProfileId: { in: ids } } });
            await db.businessNotification.deleteMany({ where: { businessProfileId: { in: ids } } });
            await db.businessTable.deleteMany({ where: { location: { businessProfileId: { in: ids } } } });
            await db.businessLocation.deleteMany({ where: { businessProfileId: { in: ids } } });
            await db.businessProduct.deleteMany({ where: { businessProfileId: { in: ids } } });
        }
        await db.businessProfile.deleteMany({ where: { businessName: { startsWith: NAME } } });
        await db.user.deleteMany({ where: { username: { startsWith: USER } } });
    }

    beforeEach(cleanup);
    afterAll(async () => { await cleanup(); await db.$disconnect(); });

    async function seedUser(role) {
        seq += 1;
        const stamp = `${Date.now()}-${seq}`;
        return db.user.create({
            data: {
                username: `${USER}-${role}${stamp}`,
                email: `tableqr-${role}${stamp}@t.test`,
                password: 'x',
                azamanId: `AZM-${String(600000000 + (Date.now() % 100000000) + seq).slice(-9)}`,
            },
        });
    }

    async function seedRestaurant({ selfServiceDineIn = true } = {}) {
        seq += 1;
        const owner = await seedUser('o');
        const profile = await db.businessProfile.create({
            data: {
                userId: owner.id,
                businessName: `${NAME} ${Date.now()}-${seq}`,
                bizId: `BIZ-TQR-${seq}-${String(Date.now()).slice(-6)}`,
                category: 'FOOD_BEVERAGE',
                kybStatus: 'VERIFIED',
                isVerified: true,
            },
        });
        if (selfServiceDineIn) {
            await db.businessProfile.update({ where: { id: profile.id }, data: { selfServiceDineIn: true } });
        }
        const location = await db.businessLocation.create({
            data: { businessProfileId: profile.id, label: 'Osu', address: 'Accra', latitude: 5.55, longitude: -0.18 },
        });
        const table = await db.businessTable.create({ data: { locationId: location.id, label: 'T4' } });
        const otherTable = await db.businessTable.create({ data: { locationId: location.id, label: 'T5' } });
        const product = await db.businessProduct.create({
            data: { businessProfileId: profile.id, name: 'Waakye', priceUsdc: '999', slug: `tableqr-${Date.now()}-${seq}` },
        });
        await db.$transaction((tx) => priceService.setPrice(tx, {
            businessProductId: product.id, amountGhs: '12.35', confirmedByType: 'BUSINESS', confirmedById: String(owner.id),
        }));
        return { owner, profile, location, table, otherTable, product };
    }

    const qrOf = async (owner, tableId) => {
        asUser(owner);
        const res = await request(app).get(`/api/business-os/restaurant/tables/${tableId}/qr`);
        expect(res.status).toBe(200);
        return res.body.qr;
    };
    const join = (user, token) => { asUser(user); return request(app).post(`/api/dine-in/tables/${token}/join`).send({}); };

    test('the owner switches default to off', async () => {
        const owner = await seedUser('d');
        const profile = await db.businessProfile.create({
            data: { userId: owner.id, businessName: `${NAME} defaults ${Date.now()}`, bizId: `BIZ-TQRD-${String(Date.now()).slice(-8)}` },
        });
        expect(profile.selfServiceDineIn).toBe(false);
        expect(profile.acceptsReservations).toBe(false);
    });

    test('scan, open, rejoin, order, kitchen, rotate', async () => {
        const r = await seedRestaurant();
        const qr = await qrOf(r.owner, r.table.id);
        expect(qr.token).toMatch(/^[A-Za-z0-9_-]{32}$/);
        expect(qr.url).toBe(`https://azaman.tech/t/${qr.token}`);
        expect((await qrOf(r.owner, r.table.id)).token).toBe(qr.token);

        const customer = await seedUser('c');
        const opened = await join(customer, qr.token);
        expect(opened.status).toBe(201);
        expect(opened.body.created).toBe(true);
        const tab = opened.body.tab;
        expect(tab).toMatchObject({
            customerId: customer.id, tableId: r.table.id, locationId: r.location.id,
            status: 'OPEN', currency: 'GHS', openedVia: 'TABLE_QR', billRequestedAt: null,
        });
        expect(tab.table).toMatchObject({ id: r.table.id, label: 'T4' });
        expect(tab.businessProfile).toMatchObject({ id: r.profile.id, bizId: r.profile.bizId });

        // The same shape GET /tabs/:tabId gives.
        asUser(customer);
        const read = await request(app).get(`/api/dine-in/tabs/${tab.id}`);
        expect(read.status).toBe(200);
        expect(Object.keys(opened.body.tab).sort()).toEqual(Object.keys(read.body.tab).sort());

        // Scanning again returns the same tab.
        const again = await join(customer, qr.token);
        expect(again.status).toBe(200);
        expect(again.body).toMatchObject({ created: false, tab: { id: tab.id } });

        // The customer orders to it, in cedis from the confirmed GHS price.
        asUser(customer);
        const line = await request(app).post(`/api/dine-in/tabs/${tab.id}/customer-items`).send({ productId: r.product.id, quantity: 2 });
        expect(line.status).toBe(201);
        expect(Number(line.body.item.lineTotalGhs)).toBe(24.7);

        // Someone else at the table is refused.
        const stranger = await seedUser('s');
        const refused = await join(stranger, qr.token);
        expect(refused.status).toBe(409);
        expect(refused.body.code).toBe('TABLE_OCCUPIED');

        // Staff see it and send it to the kitchen.
        asUser(r.owner);
        const list = await request(app).get('/api/dine-in/tabs');
        expect(list.status).toBe(200);
        expect(list.body.tabs.map((t) => [t.id, t.openedVia])).toContainEqual([tab.id, 'TABLE_QR']);
        const ticket = await request(app).post('/api/business-os/restaurant/kds').send({ dineInTabId: tab.id });
        expect(ticket.status).toBe(201);
        expect(ticket.body.order).toMatchObject({ dineInTabId: tab.id, tableNumber: 'T4' });

        // The open tab is the staff's view too.
        const notes = await db.businessNotification.findMany({ where: { businessProfileId: r.profile.id, type: 'DINE_IN_TAB_OPENED' } });
        expect(notes).toHaveLength(1);
        expect(notes[0].metadata).toMatchObject({ tabId: tab.id, openedVia: 'TABLE_QR', tableId: r.table.id });

        // Rotating retires the printed code.
        asUser(r.owner);
        const rotated = await request(app).post(`/api/business-os/restaurant/tables/${r.table.id}/qr/rotate`).send({});
        expect(rotated.status).toBe(200);
        expect(rotated.body.qr.token).not.toBe(qr.token);
        const old = await join(customer, qr.token);
        expect([old.status, old.body.code]).toEqual([404, 'TABLE_NOT_FOUND']);
        const fresh = await join(customer, rotated.body.qr.token);
        expect(fresh.status).toBe(200);
        expect(fresh.body.tab.id).toBe(tab.id);
    });

    test('a waiter marking the table Seated does not lock the customer out of their tab', async () => {
        const r = await seedRestaurant();
        const { token } = await qrOf(r.owner, r.otherTable.id);
        const customer = await seedUser('c');
        const opened = await join(customer, token);
        expect(opened.status).toBe(201);

        asUser(r.owner);
        const seated = await request(app).patch(`/api/business-os/restaurant/tables/${r.otherTable.id}/status`).send({ status: 'SEATED' });
        expect(seated.status).toBe(200);

        const again = await join(customer, token);
        expect(again.status).toBe(200);
        expect(again.body.created).toBe(false);
        expect(again.body.tab.id).toBe(opened.body.tab.id);
        expect(await db.dineInTab.count({ where: { tableId: r.otherTable.id, status: { not: 'CLOSED' } } })).toBe(1);

        // Still one tab per customer per restaurant: the other table refuses.
        const { token: other } = await qrOf(r.owner, r.table.id);
        const elsewhere = await join(customer, other);
        expect([elsewhere.status, elsewhere.body.code]).toEqual([409, 'OPEN_TAB_ELSEWHERE']);
    });

    test('a double tap opens one tab', async () => {
        const r = await seedRestaurant();
        const { token } = await qrOf(r.owner, r.otherTable.id);
        const customer = await seedUser('c');
        asUser(customer);
        const [a, b] = await Promise.all([
            request(app).post(`/api/dine-in/tables/${token}/join`).send({}),
            request(app).post(`/api/dine-in/tables/${token}/join`).send({}),
        ]);
        expect([a.status, b.status].sort()).toEqual([200, 201]);
        expect(a.body.tab.id).toBe(b.body.tab.id);
        const tabs = await db.dineInTab.findMany({ where: { tableId: r.otherTable.id } });
        expect(tabs).toHaveLength(1);
    });

    test('unknown code and switched-off business are refused, and nothing is opened', async () => {
        const customer = await seedUser('c');
        const unknown = await join(customer, 'Q'.repeat(32));
        expect([unknown.status, unknown.body.code]).toEqual([404, 'TABLE_NOT_FOUND']);

        const r = await seedRestaurant({ selfServiceDineIn: false });
        const { token } = await qrOf(r.owner, r.table.id);
        const off = await join(customer, token);
        expect([off.status, off.body.code]).toEqual([403, 'SELF_SERVICE_OFF']);
        expect(await db.dineInTab.count({ where: { businessProfileId: r.profile.id } })).toBe(0);
    });

    test('the database refuses a TABLE_QR tab without a table or a customer', async () => {
        const r = await seedRestaurant();
        const customer = await seedUser('c');
        await expect(db.dineInTab.create({
            data: { businessProfileId: r.profile.id, customerId: customer.id, status: 'OPEN', currency: 'GHS', openedVia: 'TABLE_QR' },
        })).rejects.toThrow(/ck_dineintab_opened_via/);
        await expect(db.dineInTab.create({
            data: { businessProfileId: r.profile.id, customerId: null, guestLabel: 'Ama', tableId: r.table.id, locationId: r.location.id, status: 'OPEN', currency: 'GHS', openedVia: 'TABLE_QR' },
        })).rejects.toThrow(/ck_dineintab_opened_via/);
    });
});

run('table QR DDL on the pre-change shape (real PostgreSQL)', () => {
    const SCHEMA = 'table_qr_ddl_rehearsal';
    const TABLES = ['BusinessTable', 'BusinessProfile', 'DineInTab'];
    let db;

    const inScratch = (fn) => db.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`SET LOCAL search_path TO ${SCHEMA}`);
        return fn(tx);
    });
    const applyDdl = (tx) => TABLE_SCAN_DDL.reduce((prev, s) => prev.then(() => tx.$executeRawUnsafe(s)), Promise.resolve());
    const tableLocks = (tx) => tx.$queryRawUnsafe(
        `SELECT c.relname AS relation, l.mode AS mode
           FROM pg_locks l JOIN pg_class c ON c.oid = l.relation JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE l.pid = pg_backend_pid() AND n.nspname = $1 AND c.relname = ANY($2::text[])`,
        SCHEMA, TABLES,
    );
    const columns = () => db.$queryRawUnsafe(
        `SELECT table_name, column_name, is_nullable, data_type, character_maximum_length, column_default
           FROM information_schema.columns WHERE table_schema = $1 ORDER BY table_name, column_name`, SCHEMA,
    );

    beforeAll(async () => {
        db = new PrismaClient({ datasources: { db: { url } } });
        await db.$executeRawUnsafe(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
        await db.$executeRawUnsafe(`CREATE SCHEMA ${SCHEMA}`);
        await inScratch(async (tx) => {
            await tx.$executeRawUnsafe('CREATE TABLE "BusinessProfile" ("id" TEXT PRIMARY KEY)');
            await tx.$executeRawUnsafe('CREATE TABLE "BusinessTable" ("id" TEXT PRIMARY KEY, "label" VARCHAR(50) NOT NULL)');
            await tx.$executeRawUnsafe(`CREATE TABLE "DineInTab" (
                "id" TEXT PRIMARY KEY, "customerId" INTEGER, "tableId" TEXT, "status" TEXT NOT NULL DEFAULT 'OPEN')`);
            await tx.$executeRawUnsafe(`INSERT INTO "BusinessProfile" ("id") VALUES ('bp-legacy')`);
            await tx.$executeRawUnsafe(`INSERT INTO "BusinessTable" ("id", "label") VALUES ('t-legacy', 'T1')`);
            await tx.$executeRawUnsafe(`INSERT INTO "DineInTab" ("id", "customerId", "tableId", "status") VALUES ('tab-staff', 1, 't-legacy', 'OPEN'), ('tab-walkin', NULL, NULL, 'CLOSED')`);
        });
    });
    afterAll(async () => {
        await db.$executeRawUnsafe(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
        await db.$disconnect();
    });

    test('adds the columns, the unique token index and the CHECK; existing rows keep their values', async () => {
        await inScratch(applyDdl);
        const cols = Object.fromEntries((await columns()).map((c) => [`${c.table_name}.${c.column_name}`, c]));
        expect(cols['BusinessTable.scanToken']).toMatchObject({ is_nullable: 'YES', character_maximum_length: 64 });
        expect(cols['BusinessProfile.selfServiceDineIn']).toMatchObject({ is_nullable: 'NO', data_type: 'boolean', column_default: 'false' });
        expect(cols['BusinessProfile.acceptsReservations']).toMatchObject({ is_nullable: 'NO', data_type: 'boolean', column_default: 'false' });
        expect(cols['DineInTab.openedVia']).toMatchObject({ is_nullable: 'YES', character_maximum_length: 20 });

        const idx = await db.$queryRawUnsafe('SELECT indexdef FROM pg_indexes WHERE schemaname = $1 AND indexname = $2', SCHEMA, 'BusinessTable_scanToken_key');
        expect(idx[0].indexdef).toMatch(/CREATE UNIQUE INDEX/);

        const rows = await inScratch((tx) => tx.$queryRawUnsafe('SELECT "id", "selfServiceDineIn", "acceptsReservations" FROM "BusinessProfile"'));
        expect(rows).toEqual([{ id: 'bp-legacy', selfServiceDineIn: false, acceptsReservations: false }]);
        const tabs = await inScratch((tx) => tx.$queryRawUnsafe('SELECT "id", "openedVia" FROM "DineInTab" ORDER BY "id"'));
        expect(tabs).toEqual([{ id: 'tab-staff', openedVia: null }, { id: 'tab-walkin', openedVia: null }]);

        await expect(inScratch((tx) => tx.$executeRawUnsafe(
            `INSERT INTO "DineInTab" ("id", "customerId", "tableId", "openedVia") VALUES ('bad', 1, NULL, 'TABLE_QR')`,
        ))).rejects.toThrow(/ck_dineintab_opened_via/);
        await expect(inScratch((tx) => tx.$executeRawUnsafe(
            `INSERT INTO "DineInTab" ("id", "customerId", "tableId", "openedVia") VALUES ('bad2', 1, 't-legacy', 'STAFF_GUESS')`,
        ))).rejects.toThrow(/ck_dineintab_opened_via/);
        // Two tables cannot share a token.
        await expect(inScratch(async (tx) => {
            await tx.$executeRawUnsafe(`UPDATE "BusinessTable" SET "scanToken" = 'dup'`);
            await tx.$executeRawUnsafe(`INSERT INTO "BusinessTable" ("id", "label", "scanToken") VALUES ('t2', 'T2', 'dup')`);
        })).rejects.toThrow(/23505|already exists/);
    });

    test('run again, it changes nothing and locks none of the tables', async () => {
        const before = await columns();
        const locks = await inScratch(async (tx) => {
            await applyDdl(tx);
            await applyDdl(tx);
            return tableLocks(tx);
        });
        expect(locks).toEqual([]);
        expect(await columns()).toEqual(before);
    });
});
