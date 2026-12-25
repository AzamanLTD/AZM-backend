'use strict';

// A table that was taken away can be added again under its own name.

const { createTable } = require('../services/businessLocationService');

const shop = (tables) => ({
  businessLocation: { findFirst: async ({ where }) => (where.id === 'l1' && where.businessProfileId === 'b1' ? { id: 'l1' } : null) },
  businessTable: {
    updateMany: async ({ where, data }) => {
      const found = tables.filter((t) => t.locationId === where.locationId && t.label === where.label && t.isActive === where.isActive);
      found.forEach((t) => Object.assign(t, data));
      return { count: found.length };
    },
    findUnique: async ({ where }) => tables.find((t) => t.label === where.locationId_label.label) ?? null,
    create: async ({ data }) => {
      if (tables.some((t) => t.label === data.label)) throw Object.assign(new Error('taken'), { code: 'P2002' });
      const made = { id: `t${tables.length + 1}`, isActive: true, ...data };
      tables.push(made);
      return made;
    },
  },
});

const add = (prisma, label, businessProfileId = 'b1') => createTable(prisma, { businessProfileId, locationId: 'l1', label });

test('the same name brings the old table back, not a second one', async () => {
  const tables = [{ id: 't1', locationId: 'l1', label: 'Table 1', isActive: false }];
  expect(await add(shop(tables), ' Table 1 ')).toMatchObject({ id: 't1', isActive: true });
  expect(tables).toHaveLength(1);
});

test('a name in use is still refused, and a new one is made', async () => {
  const prisma = shop([{ id: 't1', locationId: 'l1', label: 'Table 1', isActive: true }]);
  await expect(add(prisma, 'Table 1')).rejects.toMatchObject({ code: 'P2002' });
  expect(await add(prisma, 'Table 2')).toMatchObject({ label: 'Table 2' });
});

test("another business's branch takes no table", async () => {
  await expect(add(shop([]), 'Table 1', 'b2')).rejects.toThrow(/not found/i);
});
