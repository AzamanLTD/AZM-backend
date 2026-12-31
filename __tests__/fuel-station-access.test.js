'use strict';

const express = require('express');
const request = require('supertest');
const { requirePermission } = require('../middleware/requirePermission');
const registerFuel = require('../routes/businessOSFuelRoutes');
const board = require('../services/businessOS/fuelBoardService');

const right = 'fuel.board.manage';
const grant = (locationId, ...permissions) => ({ locationId, role: { permissions } });

function stationApp(permissions, roleAssignments) {
    const employee = { businessProfileId: 'biz', businessProfile: { id: 'biz' }, status: 'ACTIVE', permissions, roleAssignments };
    const db = {
        businessProfile: {
            findFirst: async ({ where }) => where.userId ? null : { id: 'biz', userId: 1 },
            findUnique: async () => ({ category: 'FUEL' }),
        },
        businessEmployee: { findFirst: async () => employee, findUnique: async () => employee },
        businessLocation: {
            findFirst: async ({ where }) => ['a', 'b'].includes(where.id) ? { id: where.id } : null,
            findMany: async ({ where }) => (where.id?.in || ['a', 'b']).map(id => ({ id, fuelBoard: [] })),
        },
    };
    const app = express();
    app.set('prisma', db);
    app.use((req, res, next) => { req.user = { id: 5, role: 'USER' }; next(); });
    registerFuel(app, requirePermission, req => req.businessProfileId, () => db);
    return request(app);
}

beforeEach(() => {
    for (const name of ['sayGrade', 'dropGrade', 'stillRight', 'priceEverywhere']) {
        jest.spyOn(board, name).mockResolvedValue({});
    }
});
afterEach(() => jest.restoreAllMocks());

test.each([[], [right]].map(stored => ({ stored })))('mixed roles use the station grant even with stored rights $stored', async ({ stored }) => {
    const api = stationApp(stored, [grant(null, 'orders.view'), grant('b', right)]);
    const list = await api.get('/fuel/stations').expect(200);
    expect(list.body).toMatchObject({ everyStation: false, stations: [{ id: 'b' }] });
    await api.put('/fuel/stations/b/grades/PETROL').expect(200);
    await api.put('/fuel/stations/a/grades/PETROL').expect(403);
    await api.delete('/fuel/stations/a/grades/PETROL').expect(403);
    await api.post('/fuel/stations/a/still-right').expect(403);
    await api.put('/fuel/grades/PETROL/price').expect(403);
    expect(board.sayGrade).toHaveBeenCalledTimes(1);
    expect(board.dropGrade).not.toHaveBeenCalled();
    expect(board.stillRight).not.toHaveBeenCalled();
    expect(board.priceEverywhere).not.toHaveBeenCalled();
});

test('a business-wide fuel grant works alongside an unrelated station role', async () => {
    const api = stationApp([], [grant(null, right), grant('a', 'orders.view')]);
    const list = await api.get('/fuel/stations').expect(200);
    expect(list.body).toMatchObject({ everyStation: true, stations: [{ id: 'a' }, { id: 'b' }] });
    await api.put('/fuel/grades/PETROL/price').expect(200);
});

test('a revoked assignment blocks a stale stored grant', async () => {
    const api = stationApp([right], [{ ...grant(null, right), revokes: [right] }]);
    await api.get('/fuel/stations').expect(403);
    await api.put('/fuel/stations/a/grades/PETROL').expect(403);
    await api.put('/fuel/grades/PETROL/price').expect(403);
});

test.each([
    { expiresAt: new Date(0) },
    { startsAt: new Date('2100-01-01') },
    { role: { permissions: [right], archivedAt: new Date(0) } },
    { role: { permissions: [right], businessProfileId: 'elsewhere' } },
])('unavailable assignments do not restore a stored wildcard on the board, queue or edits %#', async change => {
    const api = stationApp(['*'], [{ ...grant('a', right), ...change }]);
    await api.get('/fuel/stations').expect('Cache-Control', 'no-store').expect(403);
    await api.get('/fuel/requests').expect('Cache-Control', 'no-store').expect(403);
    await api.get('/fuel/stations/a/requests/request').expect('Cache-Control', 'no-store').expect(403);
    await api.post('/fuel/stations/a/requests/request/acknowledge').expect(403);
    await api.put('/fuel/stations/a/grades/PETROL').expect(403);
    await api.put('/fuel/grades/PETROL/price').expect(403);
});

test.each(['', 'bad', 'X'.repeat(161), 'a&cursor=b', Buffer.from('42:invalid id').toString('base64url')])(
    'an invalid station continuation cannot silently reset the queue %#', async cursor => {
        const api = stationApp([], [grant('a', right)]);
        const result = await api.get(`/fuel/requests?cursor=${cursor}`).expect('Cache-Control', 'no-store').expect(400);
        expect(result.body).toMatchObject({ success: false, code: 'INVALID_CURSOR' });
    },
);

test('stored station rights still work for an employee without assignments', async () => {
    const api = stationApp([right], []);
    const list = await api.get('/fuel/stations').expect('Cache-Control', 'no-store').expect(200);
    expect(list.body).toMatchObject({ everyStation: true, stations: [{ id: 'a' }, { id: 'b' }] });
    await api.put('/fuel/grades/PETROL/price').expect(200);
});

test('a person managing several named stations cannot set the business price', async () => {
    const api = stationApp([], [grant('a', right), grant('b', right)]);
    const list = await api.get('/fuel/stations').expect(200);
    expect(list.body).toMatchObject({ everyStation: false, stations: [{ id: 'a' }, { id: 'b' }] });
    await api.put('/fuel/grades/PETROL/price').expect(403);
    expect(board.priceEverywhere).not.toHaveBeenCalled();
});
