'use strict';

// =============================================================================
// A shop's shelves: the store page as the customer sees it.
//
// One shelf per active catalogue section, in the order the merchant arranged
// them (CatalogSection.displayOrder), with the merchant's featured section
// (CatalogSection.isFeatured, at most one per business) first. Products a
// section does not hold go on a last shelf, "More", which has no id.
//
// Every product carries the same truth as the other public reads: its
// confirmed cedi price (never converted), its optional USDC price, its stock
// (services/productStockDisplay.publicStockFields: "only 2 left", sold out,
// back soon) and its cut-out (media.cutoutUrl, from the Photo Studio).
// Products the owner set to HIDE leave the shelf when they run out.
//
// A section opens as a full shelf wall (sectionWall): every product of the
// section, searchable and filterable by colour, size and cedi price, with the
// filter values the section actually has.
// =============================================================================

const { withOffers } = require('./productOffers');
const priceService = require('./businessPriceService');
const { shelfVisibleWhere, publicStockFields, restockFor } = require('./productStockDisplay');
const { testingTag } = require('./testingBusiness');

const SHELF_DEFAULT = 12;
const SHELF_MAX = 24;
const WALL_MAX = 500;
const PAGE_DEFAULT = 40;
const PAGE_MAX = 100;
const MORE_SHELF_NAME = 'More';

const PRODUCT_SELECT = Object.freeze({
    id: true,
    name: true,
    description: true,
    priceUsdc: true,
    imageUrls: true,
    media: true,
    category: true,
    tags: true,
    variants: true,
    slug: true,
    stockQty: true,
    sizeStock: true,
    isAvailable: true,
    catalogSectionId: true,
    totalOrders: true,
    createdAt: true,
});

// On the public shelf: active, available, and not a run-out product set to HIDE.
const onShelfWhere = (businessProfileId, extra = {}) => ({
    businessProfileId,
    isActive: true,
    isAvailable: true,
    AND: [shelfVisibleWhere()],
    ...extra,
});

const COLOUR_NAMES = /^(colou?rs?|shade|finish)$/i;
const SIZE_NAMES = /^(sizes?|storage|capacity|memory)$/i;

// The option names a product offers under a variant group whose name matches.
function optionNames(product, nameRe) {
    const groups = Array.isArray(product?.variants) ? product.variants : [];
    const out = [];
    for (const group of groups) {
        if (!group || !nameRe.test(String(group.name || '').trim())) continue;
        for (const option of Array.isArray(group.options) ? group.options : []) {
            const name = String(option?.name ?? option ?? '').trim();
            if (name && !out.includes(name)) out.push(name);
        }
    }
    return out;
}

const cutoutOf = (product) => {
    const url = product?.media && typeof product.media === 'object' ? product.media.cutoutUrl : null;
    return typeof url === 'string' && url ? url : null;
};

// The public product, in the storefront products shape plus cutoutUrl,
// colours and sizes.
function shelfProduct(product, ghsById, restock) {
    const row = ghsById.get(product.id);
    return {
        id: product.id,
        name: product.name,
        description: product.description,
        slug: product.slug,
        category: product.category,
        tags: product.tags || [],
        variants: product.variants || [],
        catalogSectionId: product.catalogSectionId,
        imageUrls: Array.isArray(product.imageUrls) ? product.imageUrls : [],
        cutoutUrl: cutoutOf(product),
        priceUsdc: product.priceUsdc === null || product.priceUsdc === undefined ? null : Number(product.priceUsdc),
        priceGhs: row ? priceService.pesewasToGhsString(priceService.toPesewas(row.amountExact)) : null,
        colours: optionNames(product, COLOUR_NAMES),
        sizes: optionNames(product, SIZE_NAMES),
        ...publicStockFields(product, restock),
    };
}

async function publicProducts(prisma, businessProfileId, rows, logger) {
    const [ghsById, restock] = await Promise.all([
        priceService.resolveEffectiveGhsPrices(prisma, rows.map((p) => p.id)),
        restockFor(prisma, rows, logger),
    ]);
    return withOffers(prisma, rows.map((p) => shelfProduct(p, ghsById, restock)), businessProfileId);
}

// In stock first, then best sellers, then newest: a shelf leads with what
// can be bought.
const shelfOrder = (a, b) =>
    Number(a.soldOut) - Number(b.soldOut)
    || (b._orders || 0) - (a._orders || 0)
    || String(a.name).localeCompare(String(b.name));

function clampInt(value, fallback, min, max) {
    const n = Number.parseInt(value, 10);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(Math.max(n, min), max);
}

async function findShop(prisma, businessProfileId) {
    const business = await prisma.businessProfile.findUnique({
        where: { id: businessProfileId },
        select: { id: true, businessName: true, isTesting: true, category: true, isSuspended: true },
    });
    if (!business || business.isSuspended) return null;
    return business;
}

// GET /api/storefront/:businessProfileId/shelves
async function shelves(prisma, { businessProfileId, perShelf, logger }) {
    const business = await findShop(prisma, businessProfileId);
    if (!business) return null;
    const take = clampInt(perShelf, SHELF_DEFAULT, 1, SHELF_MAX);

    const sections = await prisma.catalogSection.findMany({
        where: { businessProfileId, isActive: true },
        select: { id: true, name: true, description: true, imageUrl: true, displayOrder: true, isFeatured: true },
        orderBy: [{ displayOrder: 'asc' }, { createdAt: 'asc' }],
    });
    const rows = await prisma.businessProduct.findMany({
        where: onShelfWhere(businessProfileId),
        select: PRODUCT_SELECT,
        orderBy: [{ totalOrders: 'desc' }, { name: 'asc' }],
        take: WALL_MAX,
    });
    const products = await publicProducts(prisma, businessProfileId, rows, logger);
    const orders = new Map(rows.map((r) => [r.id, r.totalOrders || 0]));
    for (const p of products) Object.defineProperty(p, '_orders', { value: orders.get(p.id), enumerable: false });

    const known = new Set(sections.map((s) => s.id));
    const bySection = new Map();
    for (const p of products) {
        const key = known.has(p.catalogSectionId) ? p.catalogSectionId : null;
        if (!bySection.has(key)) bySection.set(key, []);
        bySection.get(key).push(p);
    }

    const featured = sections.find((s) => s.isFeatured) || null;
    const ordered = featured ? [featured, ...sections.filter((s) => s.id !== featured.id)] : sections;
    const shelfOf = (section, list) => {
        const sorted = [...list].sort(shelfOrder);
        return {
            id: section ? section.id : null,
            name: section ? section.name : MORE_SHELF_NAME,
            description: section ? section.description : null,
            imageUrl: section ? section.imageUrl : null,
            featured: !!(section && section.isFeatured),
            productCount: sorted.length,
            products: sorted.slice(0, take),
        };
    };
    const out = [];
    for (const section of ordered) {
        const list = bySection.get(section.id) || [];
        if (list.length) out.push(shelfOf(section, list));
    }
    const loose = bySection.get(null) || [];
    if (loose.length) out.push(shelfOf(null, loose));

    return {
        business: { id: business.id, name: business.businessName, category: business.category, ...testingTag(business) },
        featuredSectionId: featured ? featured.id : null,
        shelves: out,
        truncated: rows.length >= WALL_MAX,
    };
}

const GHS_RE = /^\d{1,9}(\.\d{1,2})?$/;
// Pesewas as a plain number (a shop price is far below 2^53 pesewas).
const pesewasOf = (ghs) => (ghs === null || ghs === undefined ? null : Number(priceService.toPesewas(ghs)));
// What one piece costs now, with its offer: what a customer filters and sorts by.
const costOf = (product) => pesewasOf(product.offer?.nowGhs ?? product.priceGhs);

function wallFilters(query = {}) {
    const list = (v) => (Array.isArray(v) ? v : String(v ?? '').split(','))
        .map((s) => String(s).trim()).filter(Boolean).slice(0, 20);
    const money = (v) => {
        const s = String(v ?? '').trim();
        if (!s) return { value: null };
        if (!GHS_RE.test(s)) return { error: true };
        return { value: Number(priceService.toPesewas(s)) };
    };
    const min = money(query.minGhs);
    const max = money(query.maxGhs);
    if (min.error || max.error) return { error: 'minGhs and maxGhs are cedi amounts, like 150 or 150.50.' };
    const sort = ['popular', 'price_asc', 'price_desc', 'newest'].includes(query.sort) ? query.sort : 'popular';
    return {
        q: String(query.q ?? '').trim().toLowerCase().slice(0, 100),
        colours: list(query.colour ?? query.color).map((s) => s.toLowerCase()),
        sizes: list(query.size).map((s) => s.toLowerCase()),
        minPesewas: min.value,
        maxPesewas: max.value,
        inStockOnly: query.inStock === 'true' || query.inStock === '1',
        sort,
        offset: clampInt(query.offset, 0, 0, WALL_MAX),
        limit: clampInt(query.limit, PAGE_DEFAULT, 1, PAGE_MAX),
    };
}

function matches(product, f) {
    if (f.q) {
        const hay = `${product.name} ${product.description || ''} ${(product.tags || []).join(' ')}`.toLowerCase();
        if (!hay.includes(f.q)) return false;
    }
    if (f.colours.length && !product.colours.some((c) => f.colours.includes(c.toLowerCase()))) return false;
    if (f.sizes.length && !product.sizes.some((s) => f.sizes.includes(s.toLowerCase()))) return false;
    if (f.minPesewas !== null || f.maxPesewas !== null) {
        // A price filter is in cedis: a product with no cedi price is left out.
        const p = costOf(product);
        if (p === null) return false;
        if (f.minPesewas !== null && p < f.minPesewas) return false;
        if (f.maxPesewas !== null && p > f.maxPesewas) return false;
    }
    if (f.inStockOnly && product.soldOut) return false;
    return true;
}

const SORTS = {
    popular: shelfOrder,
    newest: (a, b) => (b._created || 0) - (a._created || 0),
    price_asc: (a, b) => (costOf(a) ?? Infinity) - (costOf(b) ?? Infinity),
    price_desc: (a, b) => (costOf(b) ?? -Infinity) - (costOf(a) ?? -Infinity),
};

// What the filters can offer: the values the section really has.
function facetsOf(products) {
    const colours = new Set();
    const sizes = new Set();
    let min = null;
    let max = null;
    for (const p of products) {
        p.colours.forEach((c) => colours.add(c));
        p.sizes.forEach((s) => sizes.add(s));
        const pes = costOf(p);
        if (pes !== null) {
            min = min === null ? pes : Math.min(min, pes);
            max = max === null ? pes : Math.max(max, pes);
        }
    }
    return {
        colours: [...colours].sort((a, b) => a.localeCompare(b)),
        sizes: [...sizes],
        priceGhs: min === null ? null : {
            min: priceService.pesewasToGhsString(BigInt(min)),
            max: priceService.pesewasToGhsString(BigInt(max)),
        },
    };
}

// GET /api/storefront/:businessProfileId/shelves/:sectionId ("more" for the
// products no section holds).
async function sectionWall(prisma, { businessProfileId, sectionId, query, logger }) {
    const business = await findShop(prisma, businessProfileId);
    if (!business) return { status: 404, code: 'BUSINESS_NOT_FOUND', message: 'Business not found.' };
    const filters = wallFilters(query);
    if (filters.error) return { status: 400, code: 'INVALID_FILTER', message: filters.error };

    let section = null;
    let where;
    if (sectionId === 'more') {
        const ids = (await prisma.catalogSection.findMany({
            where: { businessProfileId, isActive: true }, select: { id: true },
        })).map((s) => s.id);
        where = onShelfWhere(businessProfileId, {
            OR: [{ catalogSectionId: null }, ...(ids.length ? [{ catalogSectionId: { notIn: ids } }] : [])],
        });
    } else {
        section = await prisma.catalogSection.findFirst({
            where: { id: sectionId, businessProfileId, isActive: true },
            select: { id: true, name: true, description: true, imageUrl: true, isFeatured: true },
        });
        if (!section) return { status: 404, code: 'SECTION_NOT_FOUND', message: 'This shelf is not in the shop.' };
        where = onShelfWhere(businessProfileId, { catalogSectionId: section.id });
    }

    const rows = await prisma.businessProduct.findMany({
        where, select: PRODUCT_SELECT, orderBy: [{ totalOrders: 'desc' }, { name: 'asc' }], take: WALL_MAX,
    });
    const all = await publicProducts(prisma, businessProfileId, rows, logger);
    const byId = new Map(rows.map((r) => [r.id, r]));
    for (const p of all) {
        Object.defineProperty(p, '_orders', { value: byId.get(p.id).totalOrders || 0, enumerable: false });
        Object.defineProperty(p, '_created', { value: new Date(byId.get(p.id).createdAt).getTime() || 0, enumerable: false });
    }
    const hits = all.filter((p) => matches(p, filters)).sort(SORTS[filters.sort]);
    const page = hits.slice(filters.offset, filters.offset + filters.limit);
    return {
        status: 200,
        body: {
            success: true,
            data: {
                business: { id: business.id, name: business.businessName, category: business.category, ...testingTag(business) },
                section: section
                    ? { id: section.id, name: section.name, description: section.description, imageUrl: section.imageUrl, featured: !!section.isFeatured }
                    : { id: null, name: MORE_SHELF_NAME, description: null, imageUrl: null, featured: false },
                facets: facetsOf(all),
                total: hits.length,
                products: page,
                nextOffset: filters.offset + page.length < hits.length ? filters.offset + page.length : null,
                truncated: rows.length >= WALL_MAX,
            },
        },
    };
}

// ── Owner: arrange the shelves ──────────────────────────────────────────────

// Sets the order of the business's sections. Every id must be the
// business's; sections left out keep their relative order after these.
async function arrangeSections(prisma, { businessProfileId, orderedIds }) {
    if (!Array.isArray(orderedIds) || orderedIds.length === 0 || orderedIds.length > 200
        || orderedIds.some((id) => typeof id !== 'string' || !id)) {
        return { status: 400, code: 'INVALID_ORDER', message: 'orderedIds must be a list of section ids.' };
    }
    if (new Set(orderedIds).size !== orderedIds.length) {
        return { status: 400, code: 'INVALID_ORDER', message: 'A section is listed twice.' };
    }
    const all = await prisma.catalogSection.findMany({
        where: { businessProfileId },
        select: { id: true },
        orderBy: [{ displayOrder: 'asc' }, { createdAt: 'asc' }],
    });
    const own = new Set(all.map((s) => s.id));
    const foreign = orderedIds.filter((id) => !own.has(id));
    if (foreign.length) {
        return { status: 404, code: 'SECTION_NOT_FOUND', message: 'A section in the list is not one of this business\'s.', sectionIds: foreign };
    }
    const rest = all.map((s) => s.id).filter((id) => !orderedIds.includes(id));
    const final = [...orderedIds, ...rest];
    await prisma.$transaction(final.map((id, i) => prisma.catalogSection.update({
        where: { id }, data: { displayOrder: i }, select: { id: true },
    })));
    return { status: 200, body: { success: true, orderedIds: final } };
}

// Makes one section the featured shelf (or none): at most one per business,
// switched in one transaction so two shelves are never featured at once.
async function featureSection(prisma, { businessProfileId, sectionId, featured }) {
    if (typeof featured !== 'boolean') {
        return { status: 400, code: 'INVALID_FEATURED', message: 'featured must be true or false.' };
    }
    const section = await prisma.catalogSection.findFirst({
        where: { id: sectionId, businessProfileId }, select: { id: true, name: true },
    });
    if (!section) return { status: 404, code: 'SECTION_NOT_FOUND', message: 'Section not found.' };
    await prisma.$transaction([
        prisma.catalogSection.updateMany({
            where: { businessProfileId, isFeatured: true, ...(featured ? { id: { not: section.id } } : {}) },
            data: { isFeatured: false },
        }),
        ...(featured ? [prisma.catalogSection.update({ where: { id: section.id }, data: { isFeatured: true }, select: { id: true } })] : []),
    ]);
    return { status: 200, body: { success: true, featuredSectionId: featured ? section.id : null } };
}

module.exports = {
    SHELF_DEFAULT,
    SHELF_MAX,
    MORE_SHELF_NAME,
    onShelfWhere,
    optionNames,
    shelfProduct,
    wallFilters,
    matches,
    facetsOf,
    shelves,
    sectionWall,
    arrangeSections,
    featureSection,
};
