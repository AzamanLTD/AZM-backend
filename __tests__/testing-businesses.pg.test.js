/**
 * Azaman's own testing businesses, over HTTP on real PostgreSQL: made from the
 * admin portal, shown in the marketplace after the real ones, worked in by an
 * admin as their owner, never paid, never verified, never counted.
 */
const hasDb = !!process.env.TEST_DATABASE_URL;
const describeDb = hasDb ? describe : describe.skip;
if (!hasDb) console.warn('[testing-businesses] TEST_DATABASE_URL not set — skipping.');

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

// uuid ships as ESM only, which jest does not transform.
jest.mock('uuid', () => ({ v4: () => require('node:crypto').randomUUID() }));

const VERTICALS = ['EAT', 'SHOP', 'STAY', 'RIDE', 'FUEL'];

describeDb('testing businesses (real PostgreSQL)', () => {
    const express = require('express');
    const request = require('supertest');
    const jwt = require('jsonwebtoken');
    const { proofFor } = require('./helpers/adminProof');

    let prisma;
    let app;
    const who = {};
    const made = {};
    const businessIds = [];
    let real;
    const uniq = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const NAME = `Tb ${uniq}`;

    const as = (user, method, url, { body, scope } = {}) => {
        const call = request(app)[method](url).set('Authorization', `Bearer ${jwt.sign({ id: user.id, role: user.role, tokenVersion: 0 }, process.env.JWT_SECRET)}`);
        if (user.role === 'ADMIN') call.set(proofFor(user));
        if (scope) call.set('x-admin-business-id', scope);
        return body === undefined ? call : call.send(body);
    };
    const audits = (action, targetId) => prisma.auditLog.findMany({ where: { action, targetId } });

    beforeAll(async () => {
        process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
        process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-only-secret-for-testing-businesses';
        const { PrismaClient } = require('@prisma/client');
        prisma = new PrismaClient();
        // The checks behind "is this category stored yet" and "is one already
        // there" read the whole table: leftovers of another suite would answer.
        await prisma.businessProfile.updateMany({ where: { isTesting: true }, data: { isSuspended: true } });
        // As the release step leaves it: without a theme no page can be published.
        await require('../infra/lib/storeCatalogueRows').ensureStoreCatalogue(prisma);

        const user = (tag, data = {}) => prisma.user.create({ data: { username: `tb_${tag}_${uniq}`, email: `tb_${tag}_${uniq}@test.local`, password: 'x', ...data } });
        who.admin = await user('admin', { role: 'ADMIN' });
        who.other = await user('other', { role: 'ADMIN' });
        who.reader = await user('reader', { role: 'ADMIN' });
        who.merchant = await user('merchant');
        who.customer = await user('customer');
        await prisma.adminRoleAssignment.create({ data: { userId: who.reader.id, role: 'READ_ONLY_ADMIN', assignedBy: who.admin.id } });
        real = await prisma.businessProfile.create({
            data: { userId: who.merchant.id, bizId: `BIZ-R${uniq}`.slice(0, 30), businessName: `${NAME} real`, category: 'FOOD_BEVERAGE', kybStatus: 'VERIFIED', isVerified: true },
        });
        businessIds.push(real.id);

        app = express();
        app.set('prisma', prisma);
        app.use(express.json());
        app.use('/api', require('../middleware/testingBusinessMoney').testingBusinessMoney());
        app.use(require('../middleware/adminBusinessScope').adminBusinessScope);
        app.use('/api/admin', require('../routes/adminRoutes'));
        app.use('/api/business', require('../routes/businessRoutes'));
        app.use('/api/business-os', require('../routes/businessOSTeamChatRoutes'));
        app.use('/api/business-os', require('../routes/businessOSHotelStaffRoutes'));
        app.use('/api/business-os', require('../routes/businessOSRoutes'));
        app.use('/api/tickets', require('../routes/ticketRoutes'));
        app.use('/api/stories', require('../routes/storyRoutes'));
        app.use('/api/storefront', require('../routes/storefrontRoutes'));
        app.use('/api/marketplace-seat-map', require('../routes/marketplaceSeatMapRoutes'));
        app.use('/api/marketplace', require('../routes/marketplaceRoutes'));

        for (const vertical of VERTICALS) {
            const res = await as(who.admin, 'post', '/api/admin/testing-businesses', { body: { vertical, businessName: `${NAME} ${vertical}` } });
            made[vertical] = res;
            if (res.body.business) businessIds.push(res.body.business.id);
        }
    }, 180000);

    afterAll(async () => {
        if (!prisma) return;
        await prisma.businessProfile.updateMany({ where: { id: { in: businessIds } }, data: { isSuspended: true } });
        await prisma.adminRoleAssignment.deleteMany({ where: { userId: who.reader.id } });
        await prisma.$disconnect();
    });

    test.each(VERTICALS)('%s: made with the mark, unverified, with every piece of starter content', async (vertical) => {
        const { status, body } = made[vertical];
        expect([status, body.message]).toEqual([201, undefined]);
        expect(body.starter.missing).toEqual([]);
        expect(body.business).toMatchObject({ isTesting: true, isVerified: false, kybStatus: 'UNVERIFIED', businessName: `${NAME} ${vertical}` });
        expect(await audits('BUSINESS_TESTING_CREATED', body.business.id)).toHaveLength(1);
        const row = await prisma.businessProfile.findUnique({
            where: { id: body.business.id },
            include: { products: true, locations: true, hotelRooms: true, transitTrips: true, reviews: true, storefrontLayouts: true },
        });
        expect(row.reviews).toHaveLength(0);
        expect([Number(row.averageRating), row.reviewCount]).toEqual([0, 0]);
        expect(row.locations).toHaveLength(1);
        expect(row.storefrontLayouts.some((l) => l.status === 'PUBLISHED')).toBe(true);
        for (const p of row.products) expect(p.name).toMatch(/^Test /);
        const { PICTURES, PICTURES_AT } = require('../services/testingBusinessStarter');
        const pictures = [...row.products, ...row.hotelRooms].flatMap((x) => x.imageUrls);
        if (['EAT', 'SHOP', 'STAY'].includes(vertical)) {
            expect(pictures).toHaveLength(row.products.length + row.hotelRooms.length);
            expect(row.coverPhotoUrl).toMatch(/cover-/);
        }
        for (const url of pictures) expect(PICTURES).toHaveProperty([url.slice(PICTURES_AT.length).replace('.webp', '')]);
        expect({ EAT: row.products.length, SHOP: row.products.length, FUEL: row.products.length, STAY: row.hotelRooms.length, RIDE: row.transitTrips.length }[vertical]).toBeGreaterThan(0);
    });

    // The live database allows one business for each account (a unique index on
    // BusinessProfile.userId), so five on one account could never be made there.
    test('each belongs to a house account of its own, not to the admin, and nobody can sign in to one', async () => {
        const bcrypt = require('bcryptjs');
        const owners = new Set();
        for (const vertical of VERTICALS) {
            const { userId } = await prisma.businessProfile.findUnique({ where: { id: made[vertical].body.business.id }, select: { userId: true } });
            expect(await prisma.businessProfile.count({ where: { userId } })).toBe(1);
            const house = await prisma.user.findUnique({ where: { id: userId } });
            expect(house).toMatchObject({ role: 'USER', phoneNumber: null });
            expect(house.username).toMatch(new RegExp(`^azaman\\.testing\\.${vertical.toLowerCase()}\\d*$`));
            for (const guess of [house.password, '', 'password']) expect(await bcrypt.compare(guess, house.password)).toBe(false);
            owners.add(userId);
        }
        expect(owners.size).toBe(5);
        // The answer never carries the account.
        expect(JSON.stringify(made.EAT.body)).not.toContain('azaman.invalid');
    });

    test('a changed house account is never given a business', async () => {
        const { houseAccount, createTestingBusiness } = require('../services/testingBusinessStarter');
        const { userId } = await prisma.businessProfile.findUnique({ where: { id: made.FUEL.body.business.id }, select: { userId: true } });
        await prisma.user.update({ where: { id: userId }, data: { password: '$2a$04$somebodyelse' } });
        await prisma.businessProfile.update({ where: { id: made.FUEL.body.business.id }, data: { isSuspended: true } });
        try {
            await expect(createTestingBusiness(prisma, { body: { vertical: 'FUEL' }, actor: who.admin })).rejects.toMatchObject({ code: 'TESTING_ACCOUNT_CHANGED', status: 409 });
        } finally {
            await prisma.user.update({ where: { id: userId }, data: { password: houseAccount('FUEL').password } });
            await prisma.businessProfile.update({ where: { id: made.FUEL.body.business.id }, data: { isSuspended: false } });
        }
    });

    test('the admin who made them can order and book as a customer, without paying', async () => {
        const shop = made.SHOP.body.business;
        const product = await prisma.businessProduct.findFirst({ where: { businessProfileId: shop.id, name: 'Test mug' } });
        const order = await as(who.admin, 'post', `/api/storefront/${shop.id}/checkout`, { body: { currency: 'GHS', paymentMode: 'DIRECT', items: [{ productId: product.id, quantity: 1 }] } });
        expect([order.status, order.body.message, order.body.code]).toEqual([201, undefined, undefined]);
        const paid = await as(who.admin, 'post', `/api/storefront/${shop.id}/checkout`, { body: { currency: 'GHS', paymentMode: 'ESCROW', items: [{ productId: product.id, quantity: 1 }] } });
        expect([paid.status, paid.body.code]).toEqual([403, 'TESTING_BUSINESS_NO_MONEY']);

        const mine = await as(who.admin, 'get', '/api/business/my-orders');
        const listed = mine.body.orders.find((o) => o.businessProfileId === shop.id);
        expect([listed.isTesting, listed.businessProfile]).toEqual([true, undefined]);

        const trip = await prisma.transitTrip.findFirst({ where: { businessProfileId: made.RIDE.body.business.id }, orderBy: { departureAt: 'desc' } });
        const seats = { seatIds: ['1A'], passengerNames: ['Test rider'] };
        const booked = await as(who.admin, 'post', `/api/marketplace/transit/trips/${trip.id}/book`, { body: seats });
        expect([booked.status, booked.body.success]).toEqual([201, true]);
        const wallet = await as(who.admin, 'post', `/api/marketplace/transit/trips/${trip.id}/book`, { body: { ...seats, payWith: 'GHS' } });
        expect([wallet.status, wallet.body.code]).toEqual([403, 'TESTING_BUSINESS_NO_MONEY']);
    });

    test('a second one for the same vertical is refused', async () => {
        const res = await as(who.admin, 'post', '/api/admin/testing-businesses', { body: { vertical: 'EAT' } });
        expect([res.status, res.body.code]).toEqual([409, 'TESTING_BUSINESS_EXISTS']);
    });

    test('the admin list names the five verticals and the one each has', async () => {
        const { body } = await as(who.admin, 'get', '/api/admin/testing-businesses');
        expect(body.verticals.map((v) => [v.vertical, v.business && v.business.businessName])).toEqual(VERTICALS.map((v) => [v, `${NAME} ${v}`]));
    });

    test('only business.manage makes, marks or renames one', async () => {
        const { bizId } = made.EAT.body.business;
        const tries = [
            as(who.reader, 'get', '/api/admin/testing-businesses'),
            as(who.reader, 'post', '/api/admin/testing-businesses', { body: { vertical: 'EAT' } }),
            as(who.reader, 'put', `/api/admin/businesses/${bizId}/testing`, { body: { testing: false } }),
            as(who.reader, 'patch', `/api/admin/businesses/${bizId}/name`, { body: { businessName: 'No' } }),
            as(who.customer, 'put', `/api/admin/businesses/${bizId}/testing`, { body: { testing: false } }),
        ];
        for (const res of await Promise.all(tries)) expect(res.status).toBe(403);
        expect((await prisma.businessProfile.findUnique({ where: { bizId } })).isTesting).toBe(true);
    });

    test('the marketplace shows it with the mark, after the real one, and never as verified or featured', async () => {
        // Even when the stored row says otherwise.
        await prisma.businessProfile.update({ where: { id: made.EAT.body.business.id }, data: { totalEscrows: 999, isFeatured: true, isVerified: true } });
        const search = async (params) => (await request(app).get('/api/business/search').query({ q: NAME, category: 'FOOD_BEVERAGE', ...params })).body.businesses;
        const rows = await search({});
        expect(rows.map((b) => [b.businessName, b.isTesting, b.isVerified, b.featured])).toEqual([
            [`${NAME} real`, false, true, false], [`${NAME} EAT`, true, false, false],
        ]);
        expect((await search({ verified: 'true' })).map((b) => b.businessName)).toEqual([`${NAME} real`]);
        expect((await search({ verified: 'true', includeTesting: 'true' })).map((b) => b.businessName)).toEqual([`${NAME} real`, `${NAME} EAT`]);
        expect((await search({ sort: 'trending' })).map((b) => b.businessName)).toEqual([`${NAME} real`]);
        expect((await search({ minRating: '0.0' })).map((b) => b.businessName)).toEqual([`${NAME} real`]);
        await prisma.businessProfile.update({ where: { id: made.EAT.body.business.id }, data: { totalEscrows: 0, isFeatured: false, isVerified: false } });
    });

    test('nearby: a fuel station with the mark shows beside verified ones only when asked for', async () => {
        const near = async (params) => (await request(app).get('/api/business/search/nearby').query({ lat: 5.6037, lng: -0.187, category: 'FUEL', q: NAME, verified: 'true', ...params })).body.locations;
        expect(await near({})).toEqual([]);
        const [station] = await near({ includeTesting: 'true' });
        expect(station.businessProfile).toMatchObject({ businessName: `${NAME} FUEL`, isTesting: true, isVerified: false });
    });

    test('the store page and the trip search carry the mark', async () => {
        const page = await request(app).get(`/api/business/${made.SHOP.body.business.bizId}`);
        expect(page.body.business || page.body.businessProfile).toMatchObject({ isTesting: true, isVerified: false });
        const { search } = require('../services/transitSearchService');
        const day = new Date(Date.now() + 2 * 86400000).toISOString().slice(0, 10);
        const { departures } = await search(prisma, { from: 'Accra', to: 'Kumasi', date: day, businessProfileId: made.RIDE.body.business.id });
        expect(departures).toHaveLength(4);
        expect(departures[0]).toMatchObject({ operator: { isTesting: true }, bookable: true, fare: { currency: 'GHS' } });
    });

    test('an admin who does not own it works in it as its owner would, and the audit names them', async () => {
        const { id, bizId } = made.SHOP.body.business;
        const me = await as(who.other, 'get', '/api/business/me', { scope: id });
        expect(me.body).toMatchObject({ business: { id, isTesting: true }, access: { isOwner: false, permissions: ['*'] } });

        const renamed = await as(who.other, 'patch', '/api/business/profile', { scope: id, body: { businessName: `${NAME} Shop two` } });
        expect(renamed.status).toBe(200);
        const seen = await request(app).get('/api/business/search').query({ q: `${NAME} Shop two` });
        expect(seen.body.businesses.map((b) => b.bizId)).toEqual([bizId]);

        const product = await as(who.other, 'post', '/api/business/products', { scope: id, body: { name: 'Test mug', priceGhs: '20.00' } });
        expect([product.status, product.body.message]).toEqual([201, undefined]);
        const named = await as(who.other, 'post', '/api/business/products', { body: { businessProfileId: id, name: 'Test cap', priceGhs: '20.00' } });
        expect([named.status, named.body.message]).toEqual([201, undefined]);

        const acts = await audits('ADMIN_ACTED_IN_TESTING_BUSINESS', id);
        expect(acts.map((a) => [a.actorId, a.metadata.path]).sort()).toEqual([
            [who.other.id, '/api/business/products'], [who.other.id, '/api/business/products'], [who.other.id, '/api/business/profile'],
        ]);
    });

    test('where the owner is asked for by user id, the admin still counts as the owner', async () => {
        const { id } = made.RIDE.body.business;
        const vehicle = await prisma.transitVehicle.findFirst({ where: { businessProfileId: id }, include: { seatMap: true } });
        const trip = await prisma.transitTrip.findFirst({ where: { businessProfileId: id } });
        const { layout, rows, cols } = vehicle.seatMap;
        const seatMap = await as(who.other, 'put', `/api/marketplace-seat-map/${trip.id}`, { scope: id, body: { layout, rows, cols } });
        expect([seatMap.status, seatMap.body.message]).toEqual([200, undefined]);
        // Without the business open, the same admin is nobody there.
        expect((await as(who.other, 'put', `/api/marketplace-seat-map/${trip.id}`, { body: { layout, rows, cols } })).status).toBe(403);
        // Nor with another testing business open.
        expect((await as(who.other, 'put', `/api/marketplace-seat-map/${trip.id}`, { scope: made.EAT.body.business.id, body: { layout, rows, cols } })).status).toBe(403);

        const record = await prisma.vehicleMaintenance.create({ data: { vehicleId: vehicle.id, businessProfileId: id, type: 'SCHEDULED', description: 'Test service', scheduledDate: new Date() } });
        const journal = await as(who.other, 'get', `/api/business-os/transit/fleet/maintenance/${record.id}/journal`, { scope: id });
        expect([journal.status, journal.body.journal && journal.body.journal.owner]).toEqual([200, true]);

        const team = await as(who.other, 'get', '/api/business-os/employees/team', { scope: id });
        expect([team.status, team.body.canChat]).toEqual([200, true]);
        const shut = await as(who.other, 'get', '/api/business-os/employees/team', { scope: real.id });
        expect([shut.status, shut.body.code]).toEqual([403, 'TEAM_CHAT_PRIVATE']);
    });

    test('its live rooms, notices, tickets, papers, stories and rooms to clean open to the admin too', async () => {
        const { authorizeBusinessOrders, authorizeTrip } = require('../src/sockets/liveChannels')._internal;
        const { id } = made.SHOP.body.business;
        expect(await authorizeBusinessOrders(prisma, who.other.id, { businessProfileId: id })).toMatchObject({ ok: true, businessProfileId: id });
        expect(await authorizeBusinessOrders(prisma, who.other.id, { businessProfileId: real.id })).toMatchObject({ ok: false });
        expect(await authorizeBusinessOrders(prisma, who.customer.id, { businessProfileId: id })).toMatchObject({ ok: false });
        const trip = await prisma.transitTrip.findFirst({ where: { businessProfileId: made.RIDE.body.business.id } });
        expect(await authorizeTrip(prisma, who.other.id, { tripId: trip.id })).toMatchObject({ ok: true });

        const hotel = made.STAY.body.business.id;
        for (const [url, scope] of [
            ['/api/business/notifications', id], ['/api/business/notifications/unread-count', id], ['/api/business/kyb/status', id],
            [`/api/tickets?businessProfileId=${id}`, id], [`/api/stories/selling?businessProfileId=${id}`, id],
            ['/api/business-os/hotel/housekeeping/mine', hotel],
        ]) {
            const answer = await as(who.other, 'get', url, { scope });
            expect([url, answer.status, answer.body.message]).toEqual([url, 200, undefined]);
        }
    });

    test('in any other business the same admin only looks', async () => {
        const me = await as(who.admin, 'get', '/api/business/me', { scope: real.id });
        expect(me.status).toBe(200);
        const before = await prisma.businessProfile.findUnique({ where: { id: real.id } });
        const tries = await Promise.all([
            as(who.admin, 'patch', '/api/business/profile', { scope: real.id, body: { businessName: 'Taken over' } }),
            as(who.admin, 'post', '/api/business/products', { scope: real.id, body: { name: 'Planted', priceGhs: '1.00' } }),
            as(who.admin, 'post', '/api/business/products', { body: { businessProfileId: real.id, name: 'Planted', priceGhs: '1.00' } }),
            as(who.admin, 'post', '/api/business/catalog/sections', { body: { businessProfileId: real.id, name: 'Planted' } }),
            as(who.admin, 'put', '/api/business-os/portal-look', { scope: real.id, body: { look: {} } }),
        ]);
        for (const res of tries) expect(res.status).toBe(403);
        expect(await prisma.businessProfile.findUnique({ where: { id: real.id } })).toEqual(before);
        expect(await prisma.businessProduct.count({ where: { businessProfileId: real.id } })).toBe(0);
        expect(await prisma.catalogSection.count({ where: { businessProfileId: real.id } })).toBe(0);
        expect(await audits('ADMIN_ACTED_IN_TESTING_BUSINESS', real.id)).toHaveLength(0);
    });

    test('no money moves: the business side is refused in one voice', async () => {
        const id = made.EAT.body.business.id;
        for (const path of ['/payroll/disburse', '/finance/payout', '/pos/cash-sale', '/orders/none/refund']) {
            const res = await as(who.admin, 'post', `/api/business-os${path}`, { scope: id, body: {} });
            expect([path, res.status, res.body.code]).toEqual([path, 403, 'TESTING_BUSINESS_NO_MONEY']);
        }
    });

    test('opening a business says whether this admin may work in it or only look', async () => {
        const mayChange = async (user, id) => (await as(user, 'get', `/api/admin/marketplace-businesses/${id}`)).body.access;
        const testing = made.EAT.body.business.id;
        expect(await mayChange(who.admin, testing)).toEqual({ canChange: true });
        expect(await mayChange(who.reader, testing)).toEqual({ canChange: false });
        expect(await mayChange(who.admin, real.id)).toEqual({ canChange: false });
    });

    test('it is never verified and never featured', async () => {
        const { id, bizId } = made.EAT.body.business;
        const approve = await as(who.admin, 'post', `/api/admin/business-kyb/${bizId}/approve`, { body: {} });
        expect([approve.status, approve.body.code]).toEqual([409, 'TESTING_BUSINESS_NOT_VERIFIED']);
        const feature = await as(who.admin, 'put', `/api/admin/businesses/${bizId}/featured`, { body: { featured: true } });
        expect([feature.status, feature.body.code]).toEqual([409, 'TESTING_BUSINESS_NOT_FEATURED']);
        expect(await prisma.businessProfile.findUnique({ where: { id } })).toMatchObject({ kybStatus: 'UNVERIFIED', isVerified: false, isFeatured: false });
    });

    test('a verified business cannot be marked', async () => {
        const res = await as(who.admin, 'put', `/api/admin/businesses/${real.bizId}/testing`, { body: { testing: true } });
        expect([res.status, res.body.code]).toEqual([409, 'BUSINESS_VERIFIED']);
    });

    test('renaming from the admin portal is for testing businesses only, and is audited', async () => {
        const { id, bizId } = made.STAY.body.business;
        const res = await as(who.admin, 'patch', `/api/admin/businesses/${bizId}/name`, { body: { businessName: `  ${NAME} Stay two ` } });
        expect([res.status, res.body.business.businessName]).toEqual([200, `${NAME} Stay two`]);
        expect((await audits('BUSINESS_TESTING_RENAMED', id))[0].metadata).toMatchObject({ before: { businessName: `${NAME} STAY` }, after: { businessName: `${NAME} Stay two` } });
        const other = await as(who.admin, 'patch', `/api/admin/businesses/${real.bizId}/name`, { body: { businessName: 'Taken over' } });
        expect([other.status, other.body.code]).toEqual([409, 'NOT_A_TESTING_BUSINESS']);
        const short = await as(who.admin, 'patch', `/api/admin/businesses/${bizId}/name`, { body: { businessName: 'x' } });
        expect(short.status).toBe(400);
    });

    test('its orders and bookings are in no platform total', async () => {
        const { OF_REAL_BUSINESS } = require('../services/testingBusiness');
        await prisma.businessOrder.create({
            data: { orderRef: `ORD-${uniq}`.slice(0, 30), businessProfileId: made.SHOP.body.business.id, customerId: who.customer.id, title: 'Test order', amountUsdc: null, amountGhs: '20.00', currency: 'GHS', status: 'COMPLETED' },
        });
        const mine = { businessProfileId: made.SHOP.body.business.id };
        expect(await prisma.businessOrder.count({ where: mine })).toBeGreaterThanOrEqual(1);
        expect(await prisma.businessOrder.count({ where: { ...mine, ...OF_REAL_BUSINESS } })).toBe(0);
    });

    test('taking down hides it, bringing back shows it, and both are audited', async () => {
        const { id, bizId } = made.SHOP.body.business;
        const visible = async () => (await request(app).get('/api/business/search').query({ q: bizId })).body.businesses.length;
        expect(await visible()).toBe(1);
        await as(who.admin, 'post', `/api/admin/businesses/${bizId}/suspend`, { body: { reason: 'Old test business' } }).expect(200);
        expect(await visible()).toBe(0);
        await as(who.admin, 'post', `/api/admin/businesses/${bizId}/unsuspend`, { body: {} }).expect(200);
        expect(await visible()).toBe(1);
        expect([(await audits('BUSINESS_SUSPENDED', id)).length, (await audits('BUSINESS_UNSUSPENDED', id)).length]).toEqual([1, 1]);
    });

    test('clearing the mark is audited, and gives the admin back the right to look only', async () => {
        const { id, bizId } = made.FUEL.body.business;
        await as(who.admin, 'put', `/api/admin/businesses/${bizId}/testing`, { body: { testing: false } }).expect(200);
        expect(await audits('BUSINESS_TESTING_CLEARED', id)).toHaveLength(1);
        const refused = await as(who.other, 'patch', '/api/business/profile', { scope: id, body: { businessName: 'No longer' } });
        expect(refused.status).toBe(403);
    });

    test('a profile an admin account holds is not a store: customers do not see it, the admin portal does', async () => {
        const bizId = `BIZ-A${uniq}`.slice(0, 30);
        const own = await prisma.businessProfile.create({ data: { userId: who.admin.id, bizId, businessName: `${NAME} own`, category: 'RETAIL' } });
        businessIds.push(own.id);
        const { body } = await request(app).get('/api/business/search').query({ q: bizId });
        expect(body.businesses).toEqual([]);
        const list = await as(who.admin, 'get', '/api/admin/marketplace-businesses').query({ search: bizId });
        expect(list.body.businesses.map((b) => b.id)).toEqual([own.id]);
    });
});
