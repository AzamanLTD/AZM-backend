const { installRetailCheckoutIntegrity } = require('../infra/install-retail-checkout-integrity');

describe('retail checkout schema convergence', () => {
  test('applies the full idempotent integrity sequence', async () => {
    const prisma = {
      $executeRawUnsafe: jest.fn().mockResolvedValue(0),
    };

    const result = await installRetailCheckoutIntegrity(prisma);

    expect(result.ok).toBe(true);
    expect(result.steps).toHaveLength(17);
    expect(prisma.$executeRawUnsafe).toHaveBeenCalledTimes(17);
    expect(prisma.$executeRawUnsafe.mock.calls[0][0]).toMatch(/DROP CONSTRAINT IF EXISTS "BusinessOrder_idempotencyKey_key"/);
    expect(prisma.$executeRawUnsafe.mock.calls[2][0]).toMatch(/CREATE UNIQUE INDEX IF NOT EXISTS "BusinessOrder_businessProfileId_customerId_idempotencyKey_key"/);
    expect(prisma.$executeRawUnsafe.mock.calls[4][0]).toMatch(/BusinessOrderItem.*variants.*JSONB/);
    // Stock for each size: three steps more than before, ahead of the triggers that read it.
    expect(prisma.$executeRawUnsafe.mock.calls[6][0]).toMatch(/ADD COLUMN IF NOT EXISTS "sizeStock" JSONB/);
    expect(prisma.$executeRawUnsafe.mock.calls[7][0]).toMatch(/^CREATE OR REPLACE FUNCTION azaman_size_stock_fits/);
    expect(prisma.$executeRawUnsafe.mock.calls[8][0]).toMatch(/BusinessProduct_sizeStock_check/);
    // Function bodies and CREATE TRIGGER statements must be SEPARATE single
    // commands: Postgres rejects multi-command prepared statements, and the
    // old bundled form meant the triggers never actually installed.
    expect(prisma.$executeRawUnsafe.mock.calls[9][0]).toMatch(/^CREATE OR REPLACE FUNCTION azaman_retail_reserve_stock/);
    expect(prisma.$executeRawUnsafe.mock.calls[10][0]).toMatch(/^CREATE OR REPLACE TRIGGER azaman_retail_reserve_stock/);
    expect(prisma.$executeRawUnsafe.mock.calls[11][0]).toMatch(/^CREATE OR REPLACE FUNCTION azaman_retail_release_stock/);
    expect(prisma.$executeRawUnsafe.mock.calls[12][0]).toMatch(/^CREATE OR REPLACE TRIGGER azaman_retail_release_stock/);
    expect(prisma.$executeRawUnsafe.mock.calls[13][0]).toMatch(/^CREATE OR REPLACE FUNCTION azm_guard_smart_escrow_funding_transition/);
    expect(prisma.$executeRawUnsafe.mock.calls[13][0]).toMatch(/PENDING_SETTLEMENT/);
    expect(prisma.$executeRawUnsafe.mock.calls[13][0]).toMatch(/SETTLED.*RELEASED.*REFUNDED.*EXPIRED/);
    expect(prisma.$executeRawUnsafe.mock.calls[14][0]).toMatch(/^CREATE OR REPLACE TRIGGER azm_guard_smart_escrow_funding_transition/);
    // Held stock goes back only when the order ends before it was delivered.
    expect(prisma.$executeRawUnsafe.mock.calls[11][0]).toMatch(/OLD\."deliveredAt" IS NULL AND NEW\."deliveredAt" IS NULL AND OLD\.status NOT IN \('DELIVERED', 'COMPLETED'\)/);
    // New products are untracked (stockQty NULL) unless the merchant sets a count.
    expect(prisma.$executeRawUnsafe.mock.calls[15][0]).toMatch(/ALTER COLUMN "stockQty" DROP DEFAULT/);
    expect(prisma.$executeRawUnsafe.mock.calls[15][0]).toMatch(/column_default IS NOT NULL/);
    // Existing products are untracked until counted: zeros no stock count
    // produced go to NULL, in the same one-time block as the default drop.
    expect(prisma.$executeRawUnsafe.mock.calls[15][0]).toMatch(/SET "stockQty" = NULL[\s\S]*"stockQty" = 0[\s\S]*NOT EXISTS \(SELECT 1 FROM "StockCountItem"/);
    // The owner's out-of-stock choice, constrained to the two values.
    expect(prisma.$executeRawUnsafe.mock.calls[16][0]).toMatch(/ADD COLUMN "outOfStockDisplay" VARCHAR\(16\) NOT NULL DEFAULT 'SHOW_SOLD_OUT'/);
    expect(prisma.$executeRawUnsafe.mock.calls[16][0]).toMatch(/CHECK \("outOfStockDisplay" IN \('SHOW_SOLD_OUT', 'HIDE'\)\)/);
    for (const call of prisma.$executeRawUnsafe.mock.calls) {
      // No statement may bundle two SQL commands — that is the exact failure
      // mode (42601) that silently kept the triggers off production.
      expect(call[0].match(/;\s*(DROP|CREATE) TRIGGER/)).toBeNull();
    }
  });

  test('surfaces schema convergence failure to the boot coordinator', async () => {
    const prisma = {
      $executeRawUnsafe: jest.fn().mockRejectedValue(new Error('database unavailable')),
    };

    await expect(installRetailCheckoutIntegrity(prisma)).rejects.toThrow('database unavailable');
  });
});
