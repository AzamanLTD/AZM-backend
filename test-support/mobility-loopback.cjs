// Local integration fixture only. The temporary database and all identities
// disappear when this process exits. The real routes, sign-in check, rights
// and services run; only the sign-in itself is replaced (x-lab-user).
if (require.main !== module || process.env.MOBILITY_LAB !== '1') {
    throw new Error('Run only as a standalone local mobility lab with MOBILITY_LAB=1');
}
const HOST = '127.0.0.1';
const fuelHandoff = process.env.FUEL_HANDOFF === '1' && process.env.MOBILITY_OVERNIGHT !== '1';
const acknowledgeFuel = /^\/api\/business-os\/fuel\/stations\/station-tema\/requests\/[^/]+\/acknowledge$/;
const PORT = 53120;
const DB_PORT = 55486;
const { randomBytes } = require('node:crypto');
process.env.NODE_ENV = 'test';
process.env.DATABASE_URL = `postgresql://postgres:postgres@${HOST}:${DB_PORT}/postgres?connection_limit=1&max_idle_connection_lifetime=0&sslmode=disable`;
process.env.REDIS_URL = '';
process.env.JWT_SECRET = randomBytes(48).toString('hex');

// The routers load many services. None may reach a provider or run an
// installer from here: connections leave for loopback only.
const net = require('node:net');
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function guarded(...args) {
    const first = Array.isArray(args[0]) ? args[0][0] : args[0];
    const host = first && typeof first === 'object' ? first.host : typeof args[1] === 'string' ? args[1] : undefined;
    const local = first && typeof first === 'object' && first.path;
    if (!local && host && ![HOST, 'localhost', '::1'].includes(host)) {
        throw new Error('Mobility lab refused an outside connection');
    }
    return connect.apply(this, args);
};
const Module = require('node:module');
const load = Module._load;
Module._load = function guarded(name, ...rest) {
    if (/infra[\\/]install-/.test(name)) throw new Error('Mobility lab refused an installer');
    return load.call(this, name, ...rest);
};

const path = require('node:path');
const { execFileSync } = require('node:child_process');
const root = path.resolve(__dirname, '..');

const req = Module.createRequire(path.join(root, 'package.json'));
const { PGlite } = req('@electric-sql/pglite');
const { PGLiteSocketServer } = require('@electric-sql/pglite-socket');
const { PrismaClient, Prisma } = req('@prisma/client');
// As src/config/baseServices.js does for the real server: amounts leave as
// JSON numbers. That module also builds the providers, so it is not loaded.
Prisma.Decimal.prototype.toJSON = Prisma.Decimal.prototype.valueOf = function () {
    return Number(this.toString());
};
const express = req('express');
const jwt = req('jsonwebtoken');

(async () => {
    const pg = await PGlite.create();
    const schema = execFileSync(
        process.execPath,
        [
            req.resolve('prisma/build/index.js'),
            'migrate',
            'diff',
            '--from-empty',
            '--to-schema-datamodel',
            'prisma/schema.prisma',
            '--script',
        ],
        { cwd: root, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
    );
    await pg.exec(schema);
    const socket = new PGLiteSocketServer({ db: pg, port: DB_PORT, host: HOST });
    await socket.start();
    const db = new PrismaClient({ datasourceUrl: process.env.DATABASE_URL });

    // 1 transport owner, 2 transport manager, 3 and 4 drivers, 5 station
    // owner, 6 station attendant, 7 owner of another transport business.
    // 8 is an ordinary passenger with no employment at either operator.
    const people = [1, 2, 3, 4, 5, 6, 7, 8];
    if (fuelHandoff) people.push(9, 10);
    for (const id of people) {
        await db.user.create({
            data: { id, username: 'local' + id, email: 'test' + id + '@example.invalid', password: 'disabled' },
        });
    }
    const business = (id, userId, bizId, businessName, category) =>
        db.businessProfile.create({ data: { id, userId, bizId, businessName, category, kybStatus: 'VERIFIED' } });
    await business('ride-lab', 1, 'BIZ-RIDE-LAB', 'Local Ride', 'LOGISTICS');
    await business('ride-other', 7, 'BIZ-RIDE-OTHER', 'Other Ride', 'LOGISTICS');
    await business('fuel-lab', 5, 'BIZ-FUEL-LAB', 'Local Fuel', 'FUEL');

    // Everyone holds exactly what their role is given on hiring.
    const { EMPLOYEE_ROLE_TEMPLATES } = req('./config/permissionTemplates');
    const hire = (userId, businessProfileId, role) =>
        db.businessEmployee.create({
            data: { userId, businessProfileId, role, permissions: [...EMPLOYEE_ROLE_TEMPLATES[role].permissions] },
        });
    await hire(2, 'ride-lab', 'MANAGER');
    await hire(3, 'ride-lab', 'DRIVER');
    await hire(4, 'ride-lab', 'DRIVER');
    await hire(6, 'fuel-lab', 'STAFF');
    // Driver 3 also drives for another business.
    const elsewhere = await hire(3, 'ride-other', 'DRIVER');

    // Two trips tonight that overlap, and one at the other business.
    const today = new Date().toISOString().slice(0, 10);
    const at = (hours) => new Date(Date.parse(today + 'T00:00:00Z') + hours * 3600000);
    const trip = async (id, businessProfileId, licensePlate, origin, destination, from, to) => {
        const vehicle = await db.transitVehicle.create({
            data: { businessProfileId, type: 'VAN', make: 'Toyota', model: 'Hiace', licensePlate, capacity: 14 },
        });
        await db.transitTrip.create({
            data: {
                id,
                businessProfileId,
                vehicleId: vehicle.id,
                routeName: origin + ' - ' + destination,
                origin,
                destination,
                departureAt: at(from),
                arrivalAt: at(to),
                fareUsdc: 0,
                fareGhs: '120.00',
                availableSeats: 14,
            },
        });
        return vehicle.id;
    };
    await trip('trip-kumasi', 'ride-lab', 'GR 100-26', 'Accra', 'Kumasi', 23, 27);
    await trip('trip-takoradi', 'ride-lab', 'GR 200-26', 'Accra', 'Takoradi', 24, 28);
    const otherVehicle = await trip('trip-tamale', 'ride-other', 'GR 900-26', 'Accra', 'Tamale', 40, 50);
    const { TransitOpsService } = req('./services/businessOS/transitOpsService');
    await new TransitOpsService(db).assignDriver({
        businessProfileId: 'ride-other',
        employeeId: elsewhere.id,
        tripId: 'trip-tamale',
        vehicleId: otherVehicle,
        assignmentDate: at(40).toISOString().slice(0, 10),
    });

    // One open station, and one hidden from customers.
    const week = Object.fromEntries(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].map((d) => [d, '06:00-20:00']));
    const station = (id, label, isActive) =>
        db.businessLocation.create({
            data: {
                id,
                businessProfileId: 'fuel-lab',
                label,
                address: '12 Harbour Road',
                city: 'Tema',
                country: 'GH',
                latitude: '5.6698000',
                longitude: '-0.0166000',
                phoneNumber: '+233 24 000 0000',
                operatingHours: week,
                isPrimary: isActive,
                isActive,
            },
        });
    await station('station-tema', 'Tema Road', true);
    await station('station-depot', 'Old depot', false);
    if (fuelHandoff) {
        await hire(9, 'fuel-lab', 'CASHIER');
        // A cashier's stored rights must not take over when their station shift ends.
        const relief = await hire(10, 'fuel-lab', 'CASHIER');
        const role = await db.businessRole.create({ data: {
            businessProfileId: 'fuel-lab', key: 'TEMA_RELIEF', label: 'Tema relief attendant',
            permissions: ['fuel.board.manage'],
        } });
        await db.employeeRoleAssignment.create({ data: {
            businessProfileId: 'fuel-lab', roleId: role.id, employeeId: relief.id,
            locationId: 'station-tema', startsAt: at(21), expiresAt: new Date(+at(22) + 5 * 60000),
        } });
    }
    if (process.env.MOBILITY_OVERNIGHT === '1') {
        await db.businessLocationHoursException.create({ data: {
            locationId: 'station-tema', date: new Date(Date.now() - 86400000),
            openTime: '21:00', closeTime: '02:00', isClosed: false, note: 'Staff only',
        } });
    }

    const app = express();
    app.set('prisma', db);
    app.use(express.json());
    // The seeded coach always leaves at 23:00 UTC. Exercise real check-in
    // and arrival guards at explicit service times, even on a morning CI run.
    // Only this standalone process sees the clock. Timers and I/O stay real.
    if (process.env.MOBILITY_OVERNIGHT !== '1') {
        const { timers } = require('node:test').mock;
        timers.enable({ apis: ['Date'], now: at(22).getTime() });
        if (fuelHandoff) {
            // Advance only the local clock before signing the next request.
            // The relief shift ends five minutes before the request expires.
            app.post(acknowledgeFuel, (r, _s, next) => {
                const minute = r.get('x-lab-fuel-minute');
                if (minute === '5' || minute === '11') {
                    timers.setTime(+at(22) + Number(minute) * 60000);
                }
                next();
            });
        }
        app.post('/api/business-os/transit/trips/trip-kumasi/status', (r, _s, next) => {
            if (r.body.status === 'DEPARTED') timers.setTime(at(23).getTime());
            if (r.body.status === 'ARRIVED') timers.setTime(at(23.5).getTime());
            next();
        });
    }
    const publicStations = /^\/api\/business\/[^/]+\/locations$/;
    app.use((r, s, next) => {
        delete r.headers.authorization;
        const sent = r.get('x-lab-user');
        // Customers read the published stations without signing in.
        if (sent === undefined && r.method === 'GET' && publicStations.test(r.path)) return next();
        const id = Number(sent);
        if (!people.includes(id)) return s.sendStatus(401);
        r.headers.authorization =
            'Bearer ' + jwt.sign({ id, username: 'local' + id, tokenVersion: 0 }, process.env.JWT_SECRET, { expiresIn: '1m' });
        next();
    });
    // Only what the handoff uses.
    const used = [
        /^\/api\/business-os\/transit\/trips\/trip-kumasi\/status$/,
        /^\/api\/business-os\/employees(\/me)?$/,
        /^\/api\/business-os\/transit\/drivers(\/(assign|my-schedule|[^/]+\/status))?$/,
        /^\/api\/business-os\/locations\/[^/]+\/hours-exceptions(\/[^/]+)?$/,
        /^\/api\/marketplace\/business\/trips$/,
        /^\/api\/marketplace\/transit\/search(\/days)?$/,
        /^\/api\/business\/locations(\/[^/]+)?$/,
        publicStations,
    ];
    if (fuelHandoff) {
        used.push(
            /^\/api\/business\/fuel-requests(\/current)?$/,
            /^\/api\/business-os\/fuel\/requests$/,
            acknowledgeFuel,
        );
    }
    app.use((r, s, next) => (used.some((p) => p.test(r.path)) ? next() : s.sendStatus(404)));
    app.use('/api/business', req('./routes/businessRoutes'));
    app.use('/api/marketplace', req('./routes/marketplaceRoutes'));
    app.use('/api/business-os', req('./routes/businessOSRoutes'));
    app.listen(PORT, HOST, () => console.log('READY'));
    setTimeout(() => process.exit(0), 1200000);
})().catch((e) => {
    console.error(String(e.stack || e).slice(-1200));
    process.exit(1);
});
