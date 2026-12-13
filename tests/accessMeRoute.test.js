const express = require('express');
const request = require('supertest');

let mockUser = { id: 7 };
jest.mock('../middleware/authMiddleware', () => ({
  protect: (req, res, next) => {
    if (!mockUser) return res.status(401).json({ success: false, message: 'Not authorised' });
    req.user = mockUser;
    return next();
  },
}));

const router = require('../routes/accessRoutes');

function makeApp(prisma) {
  const app = express();
  app.set('prisma', prisma);
  app.use('/api/access', router);
  return app;
}

const biz = (id, name, epoch = 0) => ({ id, businessName: name, accessEpoch: epoch });

function prismaFor({ owned = [], employments = [], collabs = [] } = {}) {
  return {
    businessProfile: { findMany: jest.fn().mockResolvedValue(owned) },
    businessEmployee: { findMany: jest.fn().mockResolvedValue(employments) },
    businessCollaborator: { findMany: jest.fn().mockResolvedValue(collabs) },
  };
}

describe('GET /api/access/me', () => {
  beforeEach(() => { mockUser = { id: 7 }; });

  test('needs a signed-in user', async () => {
    mockUser = null;
    const res = await request(makeApp(prismaFor())).get('/api/access/me');
    expect(res.status).toBe(401);
  });

  test('returns the cached shape: version, user, one entry per business', async () => {
    const prisma = prismaFor({
      owned: [biz('biz-a', 'Alpha', 2)],
      employments: [{
        id: 'e1', role: 'CASHIER', permissions: ['orders.view', 'orders.manage'], businessProfileId: 'biz-b',
        businessProfile: biz('biz-b', 'Beta', 5),
        roleAssignments: [{
          locationId: 'loc-1', businessProfileId: 'biz-b',
          role: { key: 'CASHIER', label: 'Cashier', permissions: ['orders.view', 'orders.manage'], limits: {}, archivedAt: null },
          grants: [], revokes: [], limits: { 'orders.refund': { maxAmountMinor: 20000, currency: 'GHS' } },
        }],
      }],
    });
    const res = await request(makeApp(prisma)).get('/api/access/me');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: true, version: 7, user: { id: 7 } });
    const [owner, employee] = res.body.businesses;
    expect(owner).toMatchObject({ businessId: 'biz-a', kind: 'owner', isOwner: true, business: ['*'], outletIds: null, expiresAt: null });
    expect(employee).toMatchObject({
      businessId: 'biz-b', name: 'Beta', kind: 'employee', isOwner: false,
      roles: [{ key: 'CASHIER', label: 'Cashier', outletId: 'loc-1' }],
      business: [],
      outletIds: ['loc-1'],
      limits: { 'orders.refund': { maxAmountMinor: 20000, currency: 'GHS' } },
    });
    expect(employee.outlets['loc-1']).toEqual(expect.arrayContaining(['orders.view', 'orders.manage']));
  });

  test('an employee with no assignments gets exactly their stored set, and no outlet limit', async () => {
    const prisma = prismaFor({
      employments: [{
        id: 'e1', role: 'WAITER', permissions: ['shifts.view', 'manage_shifts'], businessProfileId: 'biz-b',
        businessProfile: biz('biz-b', 'Beta'), roleAssignments: [],
      }],
    });
    const res = await request(makeApp(prisma)).get('/api/access/me');
    expect(res.body.businesses[0].business.sort()).toEqual(['shifts.create', 'shifts.update', 'shifts.view']);
    expect(res.body.businesses[0].outletIds).toBeNull();
    expect(res.body.businesses[0].roles).toEqual([{ key: 'WAITER', label: 'Waiter', outletId: null }]);
  });

  test('sends an ETag and answers 304 when it matches', async () => {
    const prisma = prismaFor({ owned: [biz('biz-a', 'Alpha', 1)] });
    const app = makeApp(prisma);
    const first = await request(app).get('/api/access/me');
    expect(first.headers.etag).toMatch(/^"[0-9a-f]+"$/);
    expect(first.headers['cache-control']).toMatch(/private/);
    const again = await request(app).get('/api/access/me').set('If-None-Match', first.headers.etag);
    expect(again.status).toBe(304);
    const changed = await request(makeApp(prismaFor({ owned: [biz('biz-a', 'Alpha', 2)] })))
      .get('/api/access/me').set('If-None-Match', first.headers.etag);
    expect(changed.status).toBe(200);
  });

  test('?business= narrows every read to that business, and reads only for the caller', async () => {
    const prisma = prismaFor({ owned: [biz('biz-a', 'Alpha')] });
    await request(makeApp(prisma)).get('/api/access/me?business=biz-a');
    expect(prisma.businessProfile.findMany.mock.calls[0][0].where).toEqual({ userId: 7, id: 'biz-a' });
    expect(prisma.businessEmployee.findMany.mock.calls[0][0].where).toMatchObject({ userId: 7, businessProfileId: 'biz-a' });
  });

  test('a stranger gets nothing about a business they have no relationship to', async () => {
    const res = await request(makeApp(prismaFor())).get('/api/access/me?business=biz-secret');
    expect(res.status).toBe(200);
    expect(res.body.businesses).toEqual([]);
  });

  test('a database failure answers 500 with a plain message and no detail', async () => {
    const prisma = prismaFor();
    prisma.businessProfile.findMany.mockRejectedValue(new Error('connection refused to db.internal'));
    const res = await request(makeApp(prisma)).get('/api/access/me');
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toMatch(/db\.internal/);
  });

  test('it is mounted in the route registry', () => {
    const src = require('fs').readFileSync(require.resolve('../src/routes/index.js'), 'utf8');
    expect(src).toMatch(/app\.use\('\/api\/access', generalLimiter, require\('\.\.\/\.\.\/routes\/accessRoutes'\)\)/);
  });
});
