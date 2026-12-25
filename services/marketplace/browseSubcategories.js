// services/marketplace/browseSubcategories.js
// =============================================================================
// The subcategories people browse by: which ones have something to show now,
// and which chips a request for one covers. The rows themselves are data
// (infra/lib/taxonomyRows.js), so apps hold no list of their own.
// =============================================================================
'use strict';

const { Prisma } = require('@prisma/client');
const discovery = require('./discoveryService');
const { listedShopSql, onShelfSql, pricedSql, JOINS, CATEGORY, SUBCATEGORY } = require('./browseSql');

const { DiscoveryParamError } = discovery;
const { VALID_CATEGORIES } = discovery._internal;

const SUBCATEGORY_RE = /^[A-Z][A-Z0-9_]{1,39}$/;
// Real estate is not one of Azaman's marketplaces.
const LEFT_OUT = 'REAL_ESTATE';

const one = (value) => (Array.isArray(value) ? value[0] : value);
const textOf = (value, max, field) => {
    const v = one(value);
    if (v === undefined || v === null) return null;
    const s = String(v).trim();
    if (s.length > max) throw new DiscoveryParamError(field, `${field} is longer than ${max} characters`);
    return s || null;
};

const MAX_LIMIT = 50;
function limitOf(raw, fallback = 24, max = MAX_LIMIT) {
    if (raw === undefined || raw === '') return fallback;
    const n = Number(one(raw));
    if (!Number.isInteger(n) || n < 1 || n > max) throw new DiscoveryParamError('limit', `limit must be between 1 and ${max}`);
    return n;
}

function categoryOf(raw) {
    const category = textOf(raw, 40, 'category');
    if (category && (!VALID_CATEGORIES.has(category) || category === LEFT_OUT)) {
        throw new DiscoveryParamError('category', `unknown category: ${category}`);
    }
    return category;
}

// Every id asked for and the finer ones under it. An id nobody has is refused:
// an empty page would look like "nothing for sale".
async function expandSubcategories(prisma, ids) {
    if (ids.length === 0) return null;
    const bad = ids.filter((id) => !SUBCATEGORY_RE.test(id) || id === 'UNMAPPED');
    const rows = bad.length ? [] : await prisma.catalogSectionTaxonomy.findMany({
        where: { isActive: true, OR: [{ id: { in: ids } }, { parentId: { in: ids } }] },
        select: { id: true },
    });
    const found = new Set(rows.map((r) => r.id));
    const unknown = bad.length ? bad : ids.filter((id) => !found.has(id));
    if (unknown.length) throw new DiscoveryParamError('subcategory', `unknown subcategory: ${unknown.join(', ')}`);
    return [...found].sort();
}

// ─── subcategories with something to show ────────────────────────────────────

const LIST_TTL_MS = 60 * 1000;
let listed = null; // { at, pairs: Promise<Set('CATEGORY|SUB')>, prisma }

async function pairsNow(prisma, now) {
    const age = listed && listed.prisma === prisma ? now.getTime() - listed.at : -1;
    if (age >= 0 && age < LIST_TTL_MS) return listed.pairs;
    const pairs = prisma.$queryRaw(Prisma.sql`SELECT DISTINCT ${CATEGORY} AS category, ${SUBCATEGORY} AS sub
          FROM "BusinessProduct" p ${JOINS}
         WHERE (p."subcategory" IS NOT NULL OR s."taxonomy" <> 'UNMAPPED')
           AND ${listedShopSql} AND ${onShelfSql({ now })} AND ${pricedSql(now)}`)
        .then((rows) => new Set(rows.map((r) => `${r.category}|${r.sub}`)));
    listed = { at: now.getTime(), pairs, prisma };
    pairs.catch(() => { if (listed?.pairs === pairs) listed = null; });
    return pairs;
}

const BROWSED = ['FOOD_BEVERAGE', 'RETAIL', 'HOSPITALITY', 'LOGISTICS', 'FUEL'];

/** Per marketplace, in order, only the subcategories with something in the feed now. */
async function browseSubcategories(prisma, query = {}, { now = new Date() } = {}) {
    const asked = categoryOf(query.category);
    const [rows, pairs] = await Promise.all([
        prisma.catalogSectionTaxonomy.findMany({
            where: { isActive: true, id: { not: 'UNMAPPED' } }, orderBy: [{ displayOrder: 'asc' }, { id: 'asc' }],
        }),
        pairsNow(prisma, now),
    ]);
    return (asked ? [asked] : BROWSED).map((category) => ({
        category,
        subcategories: rows.filter((r) => r.isOffered
            && (r.applicableCategories.length === 0 || r.applicableCategories.includes(category))
            && rows.some((x) => (x.id === r.id || x.parentId === r.id) && pairs.has(`${category}|${x.id}`)))
            .map((r) => ({ id: r.id, label: r.label, icon: r.icon, pictureUrl: r.pictureUrl })),
    }));
}

module.exports = {
    browseSubcategories, expandSubcategories, textOf, one, categoryOf, limitOf, forget: () => { listed = null; },
};
