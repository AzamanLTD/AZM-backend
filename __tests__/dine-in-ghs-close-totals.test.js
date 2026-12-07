'use strict';

// What a dine-in tab records when it closes after payment, by currency.
// A cedi tab must record its cedi totals and never a USDC grand total it did
// not have (the dine-in currency contract keeps a GHS tab's USDC columns at
// zero). A USDC / legacy tab keeps exactly its historical write.
// Payment itself is mocked: this file is about the recorded totals only.

jest.mock('../services/businessInvoiceService', () => ({
  createInvoice: jest.fn(),
  sendInvoice: jest.fn(),
  payInvoice: jest.fn(),
}));

const { Prisma } = require('@prisma/client');
const invoiceService = require('../services/businessInvoiceService');
const DineInService = require('../services/marketplace/dineInService');

const tabRow = (overrides = {}) => ({
  id: 'tab-1', customerId: 7, status: 'FINALIZED',
  businessProfileId: 'biz-1', locationId: null, tableId: null,
  items: [{ name: 'Jollof', quantity: 2, unitPriceUsdc: 0, unitPriceGhs: '45.00' }],
  ...overrides,
});

function harness({ tab, invoice, paidInvoice }) {
  const txUpdateMany = jest.fn().mockResolvedValue({ count: 1 });
  const prisma = {
    dineInTab: {
      findUnique: jest.fn().mockResolvedValue({ ...tab, invoice }),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    $transaction: jest.fn(async (callback) => callback({
      dineInTab: {
        updateMany: txUpdateMany,
        findUnique: jest.fn().mockResolvedValue({ ...tab, status: 'CLOSED', invoice: paidInvoice, items: [] }),
      },
      businessInvoice: {},
      user: {},
    })),
  };
  invoiceService.payInvoice.mockResolvedValue({
    invoice: paidInvoice, customerPays: 1, businessReceives: 1, fee: 0,
  });
  return { prisma, closedData: () => txUpdateMany.mock.calls[0][0].data };
}

describe('dine-in tab close totals follow the tab currency', () => {
  beforeEach(() => jest.clearAllMocks());

  test('a GHS tab records its cedi grand total and tip, and no USDC totals', async () => {
    const tab = tabRow({ currency: 'GHS', grandTotalGhs: '90.00' });
    const invoice = { id: 'inv-1', status: 'SENT', currency: 'GHS', billTotalGhs: '94.50', billTotalUsdc: 0, tipUsdc: 0 };
    const paidInvoice = { ...invoice, status: 'PAID', tipGhs: '5.50' };
    const { prisma, closedData } = harness({ tab, invoice, paidInvoice });

    await new DineInService(prisma).confirmAndPay('tab-1', 7);

    const data = closedData();
    expect(data.status).toBe('CLOSED');
    expect(data.paymentMethod).toBe('AZAMAN_BALANCE');
    expect(data.grandTotalGhs).toBeInstanceOf(Prisma.Decimal);
    expect(data.grandTotalGhs.toFixed(2)).toBe('100.00');
    expect(data.tipGhs.toFixed(2)).toBe('5.50');
    expect(data).not.toHaveProperty('grandTotalUsdc');
    expect(data).not.toHaveProperty('tipUsdc');
  });

  test('a GHS tab with no tip records a zero cedi tip and the bill as its grand total', async () => {
    const tab = tabRow({ currency: 'GHS', grandTotalGhs: '90.00' });
    const invoice = { id: 'inv-1', status: 'SENT', currency: 'GHS', billTotalGhs: '90.00', billTotalUsdc: 0, tipUsdc: 0 };
    const { prisma, closedData } = harness({ tab, invoice, paidInvoice: { ...invoice, status: 'PAID' } });

    await new DineInService(prisma).confirmAndPay('tab-1', 7);

    expect(closedData().grandTotalGhs.toFixed(2)).toBe('90.00');
    expect(closedData().tipGhs.toFixed(2)).toBe('0.00');
    expect(closedData()).not.toHaveProperty('grandTotalUsdc');
  });

  test('a GHS tab whose invoice carries no cedi bill total falls back to the finalized tab total', async () => {
    const tab = tabRow({ currency: 'GHS', grandTotalGhs: '90.00' });
    const invoice = { id: 'inv-1', status: 'SENT', currency: 'GHS', billTotalGhs: null, billTotalUsdc: 0 };
    const { prisma, closedData } = harness({ tab, invoice, paidInvoice: { ...invoice, status: 'PAID', tipGhs: '10.00' } });

    await new DineInService(prisma).confirmAndPay('tab-1', 7);

    expect(closedData().grandTotalGhs.toFixed(2)).toBe('100.00');
  });

  test('a GHS tab whose bill total cannot be read leaves the grand total unwritten, not guessed', async () => {
    const tab = tabRow({ currency: 'GHS', grandTotalGhs: null });
    const invoice = { id: 'inv-1', status: 'SENT', currency: 'GHS', billTotalGhs: null, billTotalUsdc: 0 };
    const { prisma, closedData } = harness({ tab, invoice, paidInvoice: { ...invoice, status: 'PAID' } });

    await new DineInService(prisma).confirmAndPay('tab-1', 7);

    expect(closedData()).not.toHaveProperty('grandTotalGhs');
    expect(closedData()).not.toHaveProperty('grandTotalUsdc');
  });

  test('a USDC (legacy) tab keeps its historical USDC tip and grand total write', async () => {
    const tab = tabRow({ currency: null, items: [{ name: 'Meal', quantity: 1, unitPriceUsdc: 10 }] });
    const invoice = { id: 'inv-1', status: 'SENT', billTotalUsdc: 10, tipUsdc: 0 };
    const { prisma, closedData } = harness({ tab, invoice, paidInvoice: { ...invoice, status: 'PAID', tipUsdc: 2 } });

    await new DineInService(prisma).confirmAndPay('tab-1', 7);

    const data = closedData();
    expect(data.tipUsdc).toBe(2);
    expect(data.grandTotalUsdc).toBe(12);
    expect(data).not.toHaveProperty('grandTotalGhs');
    expect(data).not.toHaveProperty('tipGhs');
  });
});
