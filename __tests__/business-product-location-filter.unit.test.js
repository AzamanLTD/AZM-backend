'use strict';

const businessProductService = require('../services/businessProductService');

describe('business product location filtering', () => {
  test('equal creation times have a stable order across the cursor boundary', async () => {
    const createdAt = new Date('2026-01-01T00:00:00Z');
    const rows = ['p3', 'p2', 'p1'].map(id => ({ id, createdAt }));
    const findMany = jest.fn().mockResolvedValueOnce(rows).mockResolvedValueOnce(rows.slice(2));
    const prisma = { businessProduct: { findMany } };
    const options = { businessProfileId: 'biz-1', limit: 2 };
    const first = await businessProductService.listProducts(prisma, options);
    expect(first.nextCursor).toBe('p2');
    const second = await businessProductService.listProducts(prisma, { ...options, cursor: first.nextCursor });
    const orderBy = [{ createdAt: 'desc' }, { id: 'desc' }];
    expect(findMany).toHaveBeenNthCalledWith(1, expect.objectContaining({ orderBy, take: 3 }));
    expect(findMany).toHaveBeenNthCalledWith(2, expect.objectContaining({
      orderBy, cursor: { id: 'p2' }, skip: 1, take: 3,
    }));
    expect([...first.products, ...second.products].map(row => row.id)).toEqual(['p3', 'p2', 'p1']);
    expect(second.nextCursor).toBeNull();
  });

  test('selected location includes global and exact-location products only', async () => {
    const rows = [{ id: 'p1' }, { id: 'p2' }];
    const prisma = { businessProduct: { findMany: jest.fn().mockResolvedValue(rows) } };

    const result = await businessProductService.listProducts(prisma, {
      businessProfileId: 'biz-1', isActive: true, locationId: 'loc-2', limit: 20,
    });

    expect(result.products).toEqual(rows);
    expect(prisma.businessProduct.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: {
        businessProfileId: 'biz-1',
        isActive: true,
        OR: [{ locationId: null }, { locationId: 'loc-2' }],
      },
    }));
  });

  test('without location the existing all-products listing remains unchanged', async () => {
    const prisma = { businessProduct: { findMany: jest.fn().mockResolvedValue([]) } };
    await businessProductService.listProducts(prisma, { businessProfileId: 'biz-1', isActive: true, limit: 20 });
    expect(prisma.businessProduct.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { businessProfileId: 'biz-1', isActive: true },
    }));
  });
});
