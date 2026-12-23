const express = require('express');
const request = require('supertest');

jest.mock('../middleware/authMiddleware', () => ({
    protect(req, res, next) { req.user = { id: 10 }; next(); },
}));
jest.mock('../middleware/banGuardMiddleware', () => ({ protectActive: (req, res, next) => next() }));
jest.mock('../middleware/requirePermission', () => ({
    requirePermission: permission => (req, res, next) => {
        if (req.get('right') !== permission) return res.sendStatus(403);
        req.businessProfileId = 'shop-b';
        next();
    },
}));
const { PosOrderService } = require('../services/businessOS/posOrderService');
const router = require('../routes/businessOSPosRoutes');
const findMany = jest.fn();
const app = express();
app.set('prisma', { businessTaxPreset: { findMany } });
app.use(router);
const cash = { available: true, currency: 'GHS', methods: ['CASH'] };
const get = () => request(app).get('/pos/settlement?includeTax=1').set('right', 'orders.manage');

beforeEach(() => {
    findMany.mockReset();
    jest.spyOn(PosOrderService.prototype, 'getSettlement').mockImplementation(async () => ({ ...cash }));
});
afterEach(() => jest.restoreAllMocks());

test('a cashier sees just the applicable exact rates for the selected workplace', async () => {
    findMany.mockResolvedValue([
        { name: 'Rate', type: 'PERCENTAGE', value: '2.50000001', currency: null },
        { name: 'Flat', type: 'FLAT', value: '1.50', currency: 'GHS' },
        { name: 'Legacy', type: 'FLAT', value: '0.5', currency: null },
        { name: 'Other', type: 'FLAT', value: '8', currency: 'USDC' },
    ]);
    const response = await get().expect(200);
    expect(response.headers['cache-control']).toBe('private, no-store');
    expect(findMany.mock.calls[0][0].where).toEqual({ businessProfileId: 'shop-b', isDefault: true });
    expect(response.body).toEqual({ success: true, ...cash, taxRules: [
        { type: 'PERCENTAGE', value: '2.50000001' },
        { type: 'FLAT', value: '1.5' },
        { type: 'FLAT', value: '0.5' },
    ] });
});
test('no default is different from a failed read', async () => {
    findMany.mockResolvedValueOnce([]).mockRejectedValueOnce(new Error('offline'));
    expect((await get().expect(200)).body.taxRules).toEqual([]);
    expect((await get().expect(500)).body.taxRules).toBeUndefined();
});
test('legacy callers, refused users and a closed till do not query tax', async () => {
    await request(app).get('/pos/settlement?includeTax=1').set('right', 'orders.view').expect(403);
    await request(app).get('/pos/settlement').set('right', 'orders.manage').expect(200, { success: true, ...cash });
    PosOrderService.prototype.getSettlement.mockResolvedValue({ available: false, currency: null, methods: [] });
    expect((await get().expect(200)).body.taxRules).toBeUndefined();
    expect(findMany).not.toHaveBeenCalled();
});
