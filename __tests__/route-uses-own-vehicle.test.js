// A regular route may only name a vehicle of the business's own fleet: the
// answer carries the plate and the driver's phone, and trips are made on it.
jest.mock('../src/config/logger', () => ({ error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() }));
jest.mock('../middleware/authMiddleware', () => ({
    protect: (req, _res, next) => { req.user = { id: 5, role: 'USER' }; next(); },
    adminOnly: (_req, _res, next) => next(),
}));
jest.mock('../middleware/banGuardMiddleware', () => ({
    ...jest.requireActual('../middleware/banGuardMiddleware'),
    protectActive: (req, _res, next) => { req.user = { id: 5, role: 'USER' }; next(); },
}));

const express = require('express');
const request = require('supertest');

const THEIRS = { id: 'v-theirs', businessProfileId: 'biz-b', licensePlate: 'GT 1-20', driverPhone: '+233200000000' };

function appWith(template) {
    const db = {
        businessProfile: {
            findFirst: jest.fn(async () => ({ id: 'biz-a', userId: 5 })),
            findUnique: jest.fn(async () => ({ id: 'biz-a', userId: 5 })),
            findMany: jest.fn(async () => [{ id: 'biz-a', userId: 5 }]),
        },
        businessEmployee: { findFirst: jest.fn(async () => null), findMany: jest.fn(async () => []) },
        transitVehicle: {
            findFirst: jest.fn(async ({ where }) => (where.businessProfileId === THEIRS.businessProfileId ? THEIRS : null)),
            findUnique: jest.fn(async () => THEIRS),
        },
        transitRouteTemplate: {
            create: jest.fn(async ({ data }) => data),
            findFirst: jest.fn(async () => template),
            findMany: jest.fn(async () => [{ ...template, vehicle: THEIRS }]),
        },
        transitTrip: { create: jest.fn(), findFirst: jest.fn() },
    };
    const app = express();
    app.use(express.json());
    app.set('prisma', db);
    app.use('/api/business-os', require('../routes/businessOSRoutes'));
    return { app, db };
}
const saved = { id: 't1', businessProfileId: 'biz-a', vehicleId: 'v-theirs', typicalFareGhs: '50.00', name: 'Accra to Kumasi' };

test('a route cannot be saved with another operator\'s vehicle', async () => {
    const { app, db } = appWith(saved);
    const answer = await request(app).post('/api/business-os/transit/routes').send({ name: 'x', origin: 'a', destination: 'b', vehicleId: 'v-theirs' });
    expect(answer.status).toBe(404);
    expect(JSON.stringify(answer.body)).not.toContain(THEIRS.licensePlate);
    expect(db.transitRouteTemplate.create).not.toHaveBeenCalled();
});

test('one saved before this was checked makes no trips and shows no plate', async () => {
    const { app, db } = appWith(saved);
    const made = await request(app).post('/api/business-os/transit/routes/generate-trips').send({ templateId: 't1', startDate: '2027-01-01', daysAhead: 1 });
    expect(made.status).toBe(409);
    expect(db.transitTrip.create).not.toHaveBeenCalled();
    const list = await request(app).get('/api/business-os/transit/routes');
    expect(list.status).toBe(200);
    expect(JSON.stringify(list.body)).not.toContain(THEIRS.licensePlate);
    expect(JSON.stringify(list.body)).not.toContain(THEIRS.driverPhone);
});
