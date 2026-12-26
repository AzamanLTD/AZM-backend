'use strict';

// =============================================================================
// A product as the people of the business work on it: one shape for the list, the
// editor and the answer of a save.
//
// `revision` stands for everything a person edits, read from the row itself. The
// editor sends back the one it opened with, and a save against an older one is
// refused (services/productSaveService). It does not change when something is
// sold, and it does change whichever route changed the product. Stock is left out:
// a figure is corrected against the figure the person saw.
// =============================================================================

const { createHash } = require('node:crypto');
const { merchantStockFields, isSoldOut } = require('./productStockDisplay');
const { sizesOf, sizeList } = require('./sizeStock');

const EDITED = Object.freeze([
    'name', 'description', 'imageUrls', 'media', 'category', 'subcategory', 'catalogSectionId', 'locationId', 'tags', 'calorieCount', 'preparationMins',
    'variants', 'modifierGroups', 'deliveryTerms', 'estimatedDelivery', 'isActive', 'outOfStockDisplay', 'lowStockThreshold', 'supplierId', 'sku', 'barcode',
]);

/** The same text for the same content, whatever the order of its keys. */
function stable(value) {
    if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
    if (value && typeof value === 'object') return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stable(value[key])}`).join(',')}}`;
    return JSON.stringify(value ?? null);
}
const hashOf = (value) => createHash('sha256').update(stable(value)).digest('hex');

const cedis = (value) => (value === null || value === undefined ? null : value.toFixed(2));

/** `product` as stored, with `priceGhs` attached. */
const revisionOf = (product) => hashOf([...EDITED.map((field) => product[field] ?? null), product.priceGhs ?? null, cedis(product.costPriceGhs)]).slice(0, 32);

const picturesOf = (product) => (Array.isArray(product.imageUrls) ? product.imageUrls.filter((url) => typeof url === 'string' && url) : []);

/** One row of the list: what tells products apart, and the marks. */
function rowView(product) {
    const pictures = picturesOf(product);
    return {
        id: product.id, name: product.name, priceGhs: product.priceGhs ?? null, imageUrl: pictures[0] ?? null,
        section: product.catalogSection ? { id: product.catalogSection.id, name: product.catalogSection.name } : null,
        branch: product.location ? { id: product.location.id, label: product.location.label } : null,
        sku: product.sku ?? null, barcode: product.barcode ?? null,
        counted: product.stockQty !== null, stockQty: product.stockQty, ...merchantStockFields(product),
        countedGroup: sizesOf(product)?.group ?? null, stockBySize: sizeList(product),
        hidden: !product.isActive, hiddenByAzaman: Boolean(product.hiddenAt), soldOut: isSoldOut(product), noPicture: pictures.length === 0,
        revision: revisionOf(product),
    };
}

/** All of it, for the editor. */
const editorView = (product) => ({
    ...rowView(product), imageUrls: picturesOf(product), media: product.media ?? null, description: product.description ?? null,
    category: product.category ?? null, subcategory: product.subcategory ?? null, catalogSectionId: product.catalogSectionId ?? null, locationId: product.locationId ?? null,
    tags: product.tags ?? [], calorieCount: product.calorieCount ?? null, preparationMins: product.preparationMins ?? null,
    variants: product.variants ?? [], modifierGroups: product.modifierGroups ?? [],
    deliveryTerms: product.deliveryTerms ?? null, estimatedDelivery: product.estimatedDelivery ?? null, isActive: product.isActive,
    costPriceGhs: cedis(product.costPriceGhs), lowStockThreshold: product.lowStockThreshold ?? null, outOfStockDisplay: product.outOfStockDisplay,
    supplierId: product.supplierId ?? null, createdAt: product.createdAt, updatedAt: product.updatedAt,
});

/** What the till needs to sell it. Nothing about what the shop paid. */
const tillView = (product) => {
    const { id, name, priceGhs, imageUrl, section, branch, sku, barcode, counted, stockQty, countedGroup, stockBySize, soldOut } = rowView(product);
    return {
        id, name, priceGhs, imageUrl, section, branch, sku, barcode, counted, stockQty, countedGroup, stockBySize, soldOut,
        variants: product.variants ?? [], modifierGroups: product.modifierGroups ?? [],
    };
};

/** Somebody who only makes the pictures sees nothing commercial (services/productMedia). */
const photoView = (product) => ({
    id: product.id, name: product.name, imageUrl: picturesOf(product)[0] ?? null, imageUrls: picturesOf(product), media: product.media ?? null,
    hidden: !product.isActive, hiddenByAzaman: Boolean(product.hiddenAt), noPicture: picturesOf(product).length === 0, revision: revisionOf(product),
});

const WITH = Object.freeze({ catalogSection: { select: { id: true, name: true } }, location: { select: { id: true, label: true } } });

module.exports = { WITH, hashOf, revisionOf, rowView, editorView, tillView, photoView };
