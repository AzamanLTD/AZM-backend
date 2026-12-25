// infra/lib/storeCatalogueRows.js
// =============================================================================
// What a shop's page is built from: themes, building blocks and ready-made
// layouts. Written by infra/install-marketplace-discovery-overlay.js on every
// release and boot, because without a theme no shop can open its page editor or
// publish a page (services/storefrontService getOrCreateDraft).
//
// Only the free ones. The others need a stake, which people cannot hold yet;
// prisma/seedStorefrontThemes.js and its neighbours add them when they can.
//
// A row that is already there is never touched, so a change made to it, or
// switching it off, stays.
// =============================================================================
'use strict';

const { THEMES } = require('../../prisma/seedStorefrontThemes');
const { WIDGETS } = require('../../prisma/seedWidgetCatalog');
const { TEMPLATES } = require('../../prisma/seedLayoutTemplates');

const free = (rows) => rows.filter((row) => row.tier === 'FREE');

/** Adds the missing rows. Returns how many of each were added. */
async function ensureStoreCatalogue(prisma) {
    const themes = await prisma.businessStorefrontTheme.createMany({ data: free(THEMES), skipDuplicates: true });
    const widgets = await prisma.businessStorefrontWidgetCatalog.createMany({ data: free(WIDGETS), skipDuplicates: true });
    const [themeRows, named] = await Promise.all([
        prisma.businessStorefrontTheme.findMany({ select: { id: true, key: true } }),
        prisma.businessStorefrontLayoutTemplate.findMany({ select: { name: true } }),
    ]);
    const themeId = new Map(themeRows.map((t) => [t.key, t.id]));
    const known = new Set(named.map((t) => t.name));
    // A layout has no other name than its own, so its id is made from it: two
    // servers starting together cannot both add it.
    const templates = await prisma.businessStorefrontLayoutTemplate.createMany({
        data: free(TEMPLATES).filter((t) => !known.has(t.name)).map(({ themeKey, ...row }) => ({
            ...row, id: `layout-${row.name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`, themeId: themeId.get(themeKey) ?? null,
        })),
        skipDuplicates: true,
    });
    return { themes: themes.count, widgets: widgets.count, templates: templates.count };
}

module.exports = { ensureStoreCatalogue };
