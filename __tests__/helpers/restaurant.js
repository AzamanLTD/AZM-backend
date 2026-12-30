// A restaurant on a real database, with the real routers in front of it.
//
// The test file mocks the sign-in middlewares itself (jest.mock is per file) and
// lets them read `global.__EAT_USER__`; `as(user)` sets who is calling.
const request = require('supertest');
const express = require('express');
const priceService = require('../../services/businessPriceService');
const NotificationService = require('../../services/notificationService');
const live = require('../../src/sockets/liveChannels');
const { EMPLOYEE_ROLE_TEMPLATES } = require('../../config/permissionTemplates');

const ACTIVE_TAB_INDEX = 'DineInTab_active_tab_per_table_key';

/** A stand-in Socket.IO server that records what went to which rooms. */
function recordingIO() {
    const sent = [];
    const target = (rooms) => ({
        to: (room) => target([...rooms, room]),
        emit: (event, payload) => { sent.push({ rooms, event, payload }); },
    });
    return { sent, to: (room) => target([room]) };
}

function restaurantWorld(db, tag) {
    const NAME = `Eat ${tag} Test`;
    const USER = `eat-${tag}-user`;
    let seq = 0;
    const stamp = () => `${Date.now()}-${(seq += 1)}`;
    const io = recordingIO();
    const app = express();
    app.use(express.json());
    app.set('prisma', db);
    app.set('logger', { error: () => {}, warn: () => {} });
    app.set('socketio', io);
    app.set('notificationService', new NotificationService(db, { to: () => ({ emit() {} }), in: () => ({ fetchSockets: async () => [{}] }) }));
    app.use('/api/dine-in', require('../../routes/dineInRoutes'));
    app.use('/api/business-os', require('../../routes/businessOSRoutes'));
    app.use('/api/business-os', require('../../routes/businessOSPosRoutes'));
    app.use('/api/business-os', require('../../routes/shopFulfilmentRoutes').staffRouter);
    app.use('/api/storefront', require('../../routes/storefrontCheckoutIntegrityRoutes'));
    app.use('/api/storefront', require('../../routes/shopFulfilmentRoutes').publicRouter);
    app.use('/api/storefront', require('../../routes/storefrontRoutes'));

    const as = (user) => { global.__EAT_USER__ = user ? { id: user.id, username: user.username } : null; };
    const call = (method) => (user, path, body) => {
        as(user);
        const req = request(app)[method](`/api${path}`);
        return body === undefined ? req : req.send(body);
    };
    const get = call('get');
    const post = call('post');
    const patch = call('patch');

    async function user(role) {
        const s = stamp();
        return db.user.create({
            data: {
                username: `${USER}-${role}${s}`, email: `${USER}-${role}${s}@t.test`, password: 'x', displayName: `Guest ${role}`,
                azamanId: `AZM-${String(500000000 + Math.floor(Math.random() * 99999999))}`,
            },
        });
    }

    async function staff(profile, role) {
        const person = await user(role.toLowerCase());
        await db.businessEmployee.create({
            data: { businessProfileId: profile.id, userId: person.id, role, permissions: EMPLOYEE_ROLE_TEMPLATES[role].permissions },
        });
        return person;
    }

    async function restaurant({ category = 'FOOD_BEVERAGE', ...extra } = {}) {
        const owner = await user('o');
        const s = stamp();
        const profile = await db.businessProfile.create({
            data: {
                userId: owner.id, businessName: `${NAME} ${s}`, bizId: `BIZ-EAT-${s.slice(-9)}`, category,
                kybStatus: 'VERIFIED', isVerified: true, selfServiceDineIn: true, acceptsReservations: true, ...extra,
            },
        });
        const branch = (label) => db.businessLocation.create({
            data: { businessProfileId: profile.id, label, address: 'Accra', latitude: 5.55, longitude: -0.18 },
        });
        const osu = await branch('Osu');
        const t1 = await db.businessTable.create({ data: { locationId: osu.id, label: 'T1' } });
        const dish = async (name, amountGhs, data = {}) => {
            const row = await db.businessProduct.create({
                data: { businessProfileId: profile.id, name, priceUsdc: '999', slug: `eat-${stamp()}`, ...data },
            });
            await db.$transaction((tx) => priceService.setPrice(tx, {
                businessProductId: row.id, amountGhs, confirmedByType: 'BUSINESS', confirmedById: String(owner.id),
            }));
            return row;
        };
        const grill = await db.catalogSection.create({ data: { businessProfileId: profile.id, name: 'Grill', station: 'GRILL' } });
        const jollof = await dish('Jollof', '35.00', {
            catalogSectionId: grill.id,
            variants: [{ name: 'Size', required: true, options: [{ name: 'Regular' }, { name: 'Large', priceDeltaGhs: '15.00' }] }],
            modifierGroups: [{ name: 'Extras', required: false, maxSelection: 2, options: [{ name: 'Egg', priceDeltaGhs: '5.50' }, { name: 'Shito' }] }],
        });
        const water = await dish('Water', '4.00');
        return { owner, profile, branch, osu, t1, dish, grill, jollof, water };
    }

    const ticketsOf = (r) => db.kitchenOrder.findMany({ where: { businessProfileId: r.profile.id }, include: { items: true }, orderBy: { createdAt: 'asc' } });
    const auditOf = (action, targetId) => db.auditLog.findMany({ where: { action, targetId } });
    const noticesOf = (person) => db.notification.findMany({ where: { userId: person.id }, orderBy: { createdAt: 'asc' } });

    async function start() {
        live.setLiveIO(io);
        await db.$executeRawUnsafe(`DROP INDEX IF EXISTS "${ACTIVE_TAB_INDEX}"`);
        await db.$executeRawUnsafe(`CREATE UNIQUE INDEX "${ACTIVE_TAB_INDEX}" ON "DineInTab"("tableId")
            WHERE "status" NOT IN ('CLOSED', 'PAID', 'CANCELLED') AND "tableId" IS NOT NULL`);
        // The options a customer chose: a column kept outside the Prisma schema.
        await db.$executeRawUnsafe('ALTER TABLE "BusinessOrderItem" ADD COLUMN IF NOT EXISTS "variants" JSONB');
        await db.$executeRawUnsafe('INSERT INTO "GlobalSettings" ("id", "updatedAt", "posCashTillEnabled") VALUES (1, now(), true) ON CONFLICT ("id") DO UPDATE SET "posCashTillEnabled" = true');
    }

    async function clean() {
        global.__EAT_USER__ = null;
        io.sent.length = 0;
        const profiles = await db.businessProfile.findMany({ where: { businessName: { startsWith: NAME } }, select: { id: true } });
        const own = { businessProfileId: { in: profiles.map((p) => p.id) } };
        const at = { location: own };
        await db.sharedBill.deleteMany({ where: own });
        await db.kitchenOrder.deleteMany({ where: own });
        await db.tableBooking.deleteMany({ where: own });
        await db.restaurantWaitlistEntry.deleteMany({ where: own });
        await db.availabilityRule.deleteMany({ where: own });
        await db.dineInTab.deleteMany({ where: own });
        await db.businessInvoice.deleteMany({ where: own });
        await db.businessOrder.deleteMany({ where: own });
        await db.businessLedgerEntry.deleteMany({ where: own });
        await db.kitchenControl.deleteMany({ where: own });
        await db.businessEmployee.deleteMany({ where: own });
        await db.businessTable.deleteMany({ where: at });
        await db.businessProduct.deleteMany({ where: own });
        await db.catalogSection.deleteMany({ where: own });
        await db.businessLocation.deleteMany({ where: own });
        await db.businessProfile.deleteMany({ where: { businessName: { startsWith: NAME } } });
        await db.notification.deleteMany({ where: { user: { username: { startsWith: USER } } } });
        await db.user.deleteMany({ where: { username: { startsWith: USER } } });
    }

    async function stop() {
        await clean();
        live.setLiveIO(null);
        await db.$executeRawUnsafe('UPDATE "GlobalSettings" SET "posCashTillEnabled" = false WHERE id = 1');
        await db.$disconnect();
    }

    /** Wait for something that is done after the answer went out. */
    async function until(read) {
        for (let i = 0; i < 60; i += 1) {
            const found = await read();
            if (found && (!Array.isArray(found) || found.length)) return found;
            await new Promise((done) => { setTimeout(done, 50); });
        }
        return null;
    }

    return { app, io, as, get, post, patch, user, staff, restaurant, ticketsOf, auditOf, noticesOf, start, clean, stop, until };
}

module.exports = { restaurantWorld };
