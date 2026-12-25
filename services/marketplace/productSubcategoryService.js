// services/marketplace/productSubcategoryService.js
// =============================================================================
// A shop sorting its own things into subcategories.
//
// A thing's subcategory is its own choice (BusinessProduct.subcategory), else
// what its menu section says, else none. A thing with none is still sold and
// still in the general feed; it is only missing from the subcategory lists.
//
// "Unsorted" here means: no choice of its own, and its section does not name a
// subcategory people browse by. Suggestions come from subcategorySuggestion.js
// and are saved only when a person sends them back (setSubcategories), and only
// where the thing is still without one at that moment.
// =============================================================================
'use strict';

const { suggestSubcategory } = require('./subcategorySuggestion');

const MAX_AT_ONCE = 200;
const PAGE_DEFAULT = 50;
const PAGE_MAX = 100;
const BROWSED = ['FOOD_BEVERAGE', 'RETAIL', 'HOSPITALITY', 'LOGISTICS', 'FUEL'];

const refuse = (code, message, status = 400, extra = {}) => Object.assign(new Error(message), { code, status, statusCode: status, ...extra });
const fits = (row, category) => row.applicableCategories.length === 0 || row.applicableCategories.includes(category);

const rowsOf = (prisma) => prisma.catalogSectionTaxonomy.findMany({
    where: { isActive: true }, orderBy: [{ displayOrder: 'asc' }, { id: 'asc' }],
    select: { id: true, label: true, description: true, icon: true, applicableCategories: true, isOffered: true, parentId: true },
});
const categoryOf = async (prisma, businessProfileId) => (
    await prisma.businessProfile.findUnique({ where: { id: businessProfileId }, select: { category: true } }))?.category ?? null;

const offeredIn = (rows, category) => rows.filter((r) => r.isOffered && fits(r, category));

// A section carrying only a wide chip ("Starters") still points somewhere.
const parentsIn = (rows) => {
    const offered = new Set(rows.filter((r) => r.isOffered).map((r) => r.id));
    return new Map(rows.filter((r) => !r.isOffered && offered.has(r.parentId)).map((r) => [r.id, r.parentId]));
};

/** What a shop can choose from, per marketplace, whether or not anything is in it yet. */
async function choices(prisma) {
    const rows = await rowsOf(prisma);
    return BROWSED.map((category) => ({
        category,
        subcategories: offeredIn(rows, category).map(({ id, label, description, icon }) => ({ id, label, description, icon })),
    })).filter((c) => c.subcategories.length > 0);
}

/** The id when it may be put on a thing of this marketplace; refuses otherwise. */
async function checkSubcategory(prisma, category, value) {
    if (value === null || value === '') return null;
    const id = typeof value === 'string' ? value.trim() : '';
    const row = /^[A-Z][A-Z0-9_]{1,39}$/.test(id)
        ? await prisma.catalogSectionTaxonomy.findUnique({ where: { id }, select: { isActive: true, isOffered: true, applicableCategories: true } })
        : null;
    if (!row || !row.isActive || !row.isOffered) throw refuse('SUBCATEGORY_UNKNOWN', 'Choose a subcategory from the list.');
    if (!fits(row, category)) throw refuse('SUBCATEGORY_NOT_FOR_CATEGORY', 'That subcategory does not belong to this kind of business.');
    return id;
}

const suggestionFrom = (rows, thing) => {
    const guess = suggestSubcategory({ ...thing, parents: parentsIn(rows) });
    const row = guess && rows.find((r) => r.id === guess.id && r.isOffered);
    return row ? { id: row.id, label: row.label, from: guess.from } : null;
};

/** For one thing being typed: { id, label, from }, or null when no word fits. */
async function suggestFor(prisma, { businessProfileId, category, name, sectionId }) {
    const [rows, its, section] = await Promise.all([
        rowsOf(prisma),
        category || categoryOf(prisma, businessProfileId),
        sectionId ? prisma.catalogSection.findFirst({ where: { id: sectionId, businessProfileId }, select: { name: true, taxonomy: true } }) : null,
    ]);
    return suggestionFrom(rows, { category: its, name, section });
}

/** For a thing just saved without a subcategory. Null when it needs none. */
async function suggestForSaved(prisma, businessProfileId, product) {
    if (product.subcategory) return null;
    const [rows, its, section] = await Promise.all([
        rowsOf(prisma),
        product.category || categoryOf(prisma, businessProfileId),
        product.catalogSectionId
            ? prisma.catalogSection.findUnique({ where: { id: product.catalogSectionId }, select: { name: true, taxonomy: true } }) : null,
    ]);
    if (section && rows.some((r) => r.isOffered && r.id === section.taxonomy)) return null;
    return suggestionFrom(rows, { category: its, name: product.name, section });
}

/** { total, products: [{ id, name, imageUrl, category, section, suggestion }], nextCursor } */
async function unsorted(prisma, businessProfileId, { limit, cursor } = {}) {
    const take = limit === undefined ? PAGE_DEFAULT : Number(limit);
    if (!Number.isInteger(take) || take < 1 || take > PAGE_MAX) throw refuse('BAD_LIMIT', `limit must be between 1 and ${PAGE_MAX}`);
    const gone = () => refuse('BAD_CURSOR', 'That page is not available. Load the list again.');
    if (cursor !== undefined && (typeof cursor !== 'string' || cursor.length > 64)) throw gone();
    const [rows, category, after] = await Promise.all([
        rowsOf(prisma), categoryOf(prisma, businessProfileId),
        cursor ? prisma.businessProduct.findFirst({ where: { id: cursor, businessProfileId }, select: { id: true, createdAt: true } }) : null,
    ]);
    if (cursor && !after) throw gone();
    // Only marketplaces that have subcategories: a bus seat needs none.
    const sortable = BROWSED.filter((c) => offeredIn(rows, c).length > 0);
    const where = {
        businessProfileId, isActive: true, subcategory: null,
        AND: [
            { OR: [{ catalogSectionId: null }, { catalogSection: { taxonomy: { notIn: rows.filter((r) => r.isOffered).map((r) => r.id) } } }] },
            { OR: [{ category: { in: sortable } }, ...(sortable.includes(category) ? [{ category: null }] : [])] },
        ],
    };
    const [total, found] = await Promise.all([
        prisma.businessProduct.count({ where }),
        prisma.businessProduct.findMany({
            // Compared by value: the last thing of the page before has usually
            // been sorted since, and is no longer in this list.
            where: after
                ? { AND: [where, { OR: [{ createdAt: { lt: after.createdAt } }, { createdAt: after.createdAt, id: { gt: after.id } }] }] }
                : where,
            orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
            take: take + 1,
            select: { id: true, name: true, category: true, imageUrls: true, catalogSection: { select: { id: true, name: true, taxonomy: true } } },
        }),
    ]);
    const page = found.slice(0, take);
    return {
        total,
        products: page.map((p) => ({
            id: p.id, name: p.name, category: p.category || category,
            imageUrl: Array.isArray(p.imageUrls) && typeof p.imageUrls[0] === 'string' ? p.imageUrls[0] : null,
            section: p.catalogSection ? { id: p.catalogSection.id, name: p.catalogSection.name } : null,
            suggestion: suggestionFrom(rows, { category: p.category || category, name: p.name, section: p.catalogSection }),
        })),
        nextCursor: found.length > take ? page[page.length - 1].id : null,
    };
}

/**
 * Saves what a person accepted. Every line is checked before any is written. A
 * thing that got a subcategory in the meantime keeps it and is named in
 * `skipped`: nothing a person chose is overwritten here.
 */
async function setSubcategories(prisma, businessProfileId, items) {
    if (!Array.isArray(items) || items.length === 0) throw refuse('NOTHING_TO_SAVE', 'Send at least one product.');
    if (items.length > MAX_AT_ONCE) throw refuse('TOO_MANY', `At most ${MAX_AT_ONCE} products at once.`);
    const wanted = new Map();
    for (const item of items) {
        const id = item?.productId;
        if (typeof id !== 'string' || !id || id.length > 64) throw refuse('PRODUCT_NOT_FOUND', 'One of the products was not found.', 404);
        if (wanted.has(id)) throw refuse('PRODUCT_TWICE', 'A product is in the list twice.', 400, { productId: id });
        wanted.set(id, item.subcategory);
    }
    const [rows, category, products] = await Promise.all([
        rowsOf(prisma),
        categoryOf(prisma, businessProfileId),
        prisma.businessProduct.findMany({
            where: { id: { in: [...wanted.keys()] }, businessProfileId }, select: { id: true, name: true, category: true },
        }),
    ]);
    const mine = new Map(products.map((p) => [p.id, p]));
    const groups = new Map();
    for (const [productId, subcategory] of wanted) {
        const product = mine.get(productId);
        if (!product) throw refuse('PRODUCT_NOT_FOUND', 'One of the products was not found.', 404, { productId });
        const row = rows.find((r) => r.id === subcategory && r.isOffered);
        if (!row) throw refuse('SUBCATEGORY_UNKNOWN', `Choose a subcategory from the list for ${product.name}.`, 400, { productId });
        if (!fits(row, product.category || category)) {
            throw refuse('SUBCATEGORY_NOT_FOR_CATEGORY', `${row.label} is not a subcategory for ${product.name}.`, 400, { productId });
        }
        groups.set(subcategory, [...(groups.get(subcategory) || []), productId]);
    }
    const written = await prisma.$transaction([...groups].map(([subcategory, ids]) => prisma.businessProduct.updateManyAndReturn({
        where: { id: { in: ids }, businessProfileId, subcategory: null },
        data: { subcategory },
        select: { id: true, subcategory: true },
    })));
    const saved = written.flat().map((r) => ({ productId: r.id, subcategory: r.subcategory }));
    const did = new Set(saved.map((s) => s.productId));
    return { saved, skipped: [...wanted.keys()].filter((id) => !did.has(id)) };
}

module.exports = { choices, checkSubcategory, suggestFor, suggestForSaved, unsorted, setSubcategories, MAX_AT_ONCE };
