'use strict';

const { Prisma } = require('@prisma/client');
const { PosOrderService } = require('../services/businessOS/posOrderService');

// The merchant's confirmed, current cedi price: what the till charges.
const ghsPrice = (businessProductId, amount) => ({
  id: `price-${businessProductId}`, businessProductId, currency: 'GHS', amountExact: new Prisma.Decimal(amount),
  scope: 'DEFAULT', locationId: null, status: 'ACTIVE', confirmedByType: 'BUSINESS',
  confirmedAt: new Date('2026-11-01T00:00:00Z'), effectiveFrom: new Date('2026-11-01T00:00:00Z'), effectiveTo: null,
});

describe('POS global/branch product boundary', () => {
  test('locationless POS pricing only queries global products', async () => {
    const tx = {
      businessProduct: {
        findFirst: jest.fn().mockResolvedValue({ id: 'global-1', name: 'Global Item', stockQty: null }),
      },
      businessPrice: { findMany: jest.fn().mockResolvedValue([ghsPrice('global-1', '12.00')]) },
    };
    const service = new PosOrderService({});

    const priced = await service._priceItems(tx, 'biz-1', [{ productId: 'global-1', quantity: 2 }], null);

    // _priceItems returns an exact Prisma.Decimal subtotal (no float path),
    // in cedis: the priced line total is exact to the pesewa.
    expect(priced.subtotal.toFixed(2)).toBe('24.00');
    expect(priced.items[0].lineTotalGhs.toFixed(2)).toBe('24.00');
    expect(tx.businessProduct.findFirst).toHaveBeenCalledWith({
      where: {
        id: 'global-1',
        businessProfileId: 'biz-1',
        isActive: true,
        isAvailable: true,
        locationId: null,
      },
      // The size and options of a line are priced and counted, so they are read too.
      select: expect.objectContaining({ id: true, name: true, stockQty: true, variants: true, modifierGroups: true, sizeStock: true }),
    });
    expect(tx.businessProduct.findFirst.mock.calls[0][0].select).not.toHaveProperty('priceUsdc');
  });

  test('location-scoped POS pricing still permits global and exact-location products', async () => {
    const tx = {
      businessProduct: {
        findFirst: jest.fn().mockResolvedValue({ id: 'branch-1', name: 'Branch Item', stockQty: null }),
      },
      businessPrice: { findMany: jest.fn().mockResolvedValue([ghsPrice('branch-1', '15.00')]) },
    };
    const service = new PosOrderService({});

    await service._priceItems(tx, 'biz-1', [{ productId: 'branch-1', quantity: 1 }], 'loc-1');

    expect(tx.businessProduct.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        id: 'branch-1',
        businessProfileId: 'biz-1',
        OR: [{ locationId: null }, { locationId: 'loc-1' }],
      }),
    }));
  });
});
