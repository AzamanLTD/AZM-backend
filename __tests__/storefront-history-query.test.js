// =============================================================================
// GET /api/storefront/me/history answers the version history.
//
// storefrontService.getHistory included `theme` on
// BusinessStorefrontLayoutVersion, which has only a themeId column and no
// theme relation, so every history read failed (400). The stub refuses what
// Prisma refuses; the row still carries themeId.
// =============================================================================

const storefrontService = require('../services/storefrontService');
const { schemaCheckedPrisma } = require('./helpers/schemaCheckedPrisma');

test('the history reads the versions of this business, newest first', async () => {
    const prisma = schemaCheckedPrisma({
        businessStorefrontLayoutVersion: { findMany: async () => [{ id: 'v2', version: 2, themeId: 'midnight' }, { id: 'v1', version: 1, themeId: 'sand' }] },
    });
    const rows = await storefrontService.getHistory(prisma, 'biz', 20);
    expect(rows.map((r) => r.themeId)).toEqual(['midnight', 'sand']);
    expect(prisma.calls[0].args).toEqual({ where: { businessProfileId: 'biz' }, orderBy: { version: 'desc' }, take: 20 });
});
