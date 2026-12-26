'use strict';

// =============================================================================
// ONE SAVE OF A PRODUCT, all or nothing: its words, cedi price, pictures, sizes and
// options, section, branch, stock, cost and codes in one transaction. A restaurant's
// dish is the same row and is saved the same way.
//
//   • A field left out stays. A field sent empty (null or "") is emptied; the name
//     and the price cannot be.
//   • Each part needs the right it needs on its own route (PARTS below). One part
//     somebody may not change refuses the whole save.
//   • `idempotencyKey`: the same save sent again answers with the product and writes
//     nothing. The key is claimed in the save's own transaction (ProductSave).
//   • `revision`: from the product as it was opened. Changed since: 409 with the
//     product as it is now.
//   • `stockQty` with `expectedStockQty`, the figure the person saw. The same figure
//     twice means "not touched", so what was sold meanwhile stays sold. The same for
//     `stockBySize` with `expectedStockBySize` when stock is counted by size.
//
// The older routes (PATCH /products/:id, /photos, /price-ghs, /retail/.../barcode)
// keep working and are checked by the same code (businessProductService).
// =============================================================================

const { randomUUID } = require('node:crypto');
const { Prisma } = require('@prisma/client');
const products = require('./businessProductService');
const { PRODUCT_PHOTO_WORK, storedPictureUrls } = require('./productMedia');
const { cleanStockSettings, MAX_STOCK_QTY } = require('./productStockDisplay');
const { parseCostGhs, RetailCostError } = require('./retailCostService');
const { recordStockChange } = require('./businessOS/stockMovementService');
const { hasPermission } = require('./businessActor');
const { logBusinessAudit } = require('../utils/businessAudit');
const { WITH, hashOf, revisionOf, editorView } = require('./productWorkView');
const sizes = require('./sizeStock');

const { sizesOf, sizeList, sameSizes } = sizes;

const PRODUCT_WORK = Object.freeze(['restaurant.menu.manage', 'retail.manage']);
const PARTS = Object.freeze([
    { rights: PRODUCT_PHOTO_WORK, fields: ['imageUrls', 'media'], words: 'the pictures' },
    { rights: ['retail.manage'], fields: ['stockQty', 'outOfStockDisplay', 'lowStockThreshold', 'costPriceGhs', 'sku', 'barcode', 'supplierId', 'stockBySize', 'countedGroup'], words: 'stock, cost and codes' },
    {
        rights: PRODUCT_WORK, words: 'this product',
        fields: ['name', 'priceGhs', 'description', 'category', 'subcategory', 'catalogSectionId', 'locationId', 'tags', 'calorieCount', 'preparationMins',
            'variants', 'modifierGroups', 'deliveryTerms', 'estimatedDelivery', 'isActive'],
    },
]);
/** Checked by the same code as the older routes. */
const SHARED_FIELDS = Object.freeze(['name', 'description', 'imageUrls', 'media', 'category', 'catalogSectionId', 'locationId', 'tags', 'calorieCount', 'preparationMins',
    'variants', 'modifierGroups', 'deliveryTerms', 'estimatedDelivery']);
const EMPTY_LISTS = Object.freeze(['tags', 'imageUrls', 'variants', 'modifierGroups']);
/** The columns' own widths. */
const LONGEST = Object.freeze({
    description: [1000, 'The description'], deliveryTerms: [500, 'The delivery text'], estimatedDelivery: [100, 'The delivery time'],
    sku: [50, 'The SKU'], barcode: [100, 'The barcode'],
});

const refuse = (status, code, message, more = {}) => { throw Object.assign(new Error(message), { status, statusCode: status, code, ...more }); };

/** Only what was sent, with "" as null. */
function sentIn(body) {
    const sent = {};
    for (const { fields } of PARTS) for (const field of fields) if (body[field] !== undefined) sent[field] = body[field] === '' ? null : body[field];
    return sent;
}

function checkRights(sent, permissions, isNew) {
    if (isNew && !hasPermission(permissions, PRODUCT_WORK)) refuse(403, 'NOT_ALLOWED', 'You are not allowed to add products.');
    for (const { fields, rights, words } of PARTS) {
        const asked = fields.filter((field) => sent[field] !== undefined);
        if (asked.length && !hasPermission(permissions, rights)) refuse(403, 'NOT_ALLOWED', `You are not allowed to change ${words}.`, { fields: asked });
    }
}

/** Two options with one name could not be told apart in the basket. */
function checkNames(groups) {
    const lists = [groups, ...groups.map((group) => group.options || [])];
    for (const list of lists) {
        const names = list.map((one) => one.name.toLowerCase());
        if (new Set(names).size !== names.length) refuse(400, 'OPTION_TWICE', 'Two options have the same name. Give each its own.');
    }
}

function wordsAndOptions(sent, stored) {
    const input = {};
    for (const field of SHARED_FIELDS) if (sent[field] !== undefined) input[field] = sent[field] === null && EMPTY_LISTS.includes(field) ? [] : sent[field];
    for (const [field, [max, words]] of Object.entries(LONGEST)) {
        if (sent[field] != null && String(sent[field]).length > max) refuse(400, 'TOO_LONG', `${words} can have at most ${max} letters.`, { field });
    }
    if (input.name !== undefined && (typeof input.name !== 'string' || input.name.trim().length < 2 || input.name.trim().length > 200)) {
        refuse(400, 'NAME_REQUIRED', 'Give it a name of 2 to 200 letters.', { field: 'name' });
    }
    if (Array.isArray(input.imageUrls) && input.imageUrls.length > 10) refuse(400, 'TOO_MANY_PICTURES', 'A product can have at most 10 pictures.', { field: 'imageUrls' });
    let data;
    try {
        data = products.validateFields(input, { partial: true, stored });
    } catch (err) {
        if (err.code || err.constructor !== Error) throw err;
        refuse(400, 'INVALID_FIELD', err.message);
    }
    if (data.media === null) data.media = Prisma.DbNull;
    for (const field of ['variants', 'modifierGroups']) if (data[field]) checkNames(data[field]);
    return data;
}

function stockCostAndCodes(sent) {
    const { data, error } = cleanStockSettings({ outOfStockDisplay: sent.outOfStockDisplay ?? undefined, stockQty: sent.stockQty });
    if (error) refuse(400, 'INVALID_STOCK_SETTING', `Stock is a whole number from 0 to ${MAX_STOCK_QTY}, or empty when you do not count it.`);
    if (sent.lowStockThreshold !== undefined) {
        const level = sent.lowStockThreshold === null ? null : Number(sent.lowStockThreshold);
        if (level !== null && (!Number.isInteger(level) || level < 0 || level > MAX_STOCK_QTY)) refuse(400, 'INVALID_LOW_LEVEL', 'The level to warn at is a whole number, 0 or more.');
        data.lowStockThreshold = level;
    }
    if (sent.costPriceGhs !== undefined) {
        try {
            data.costPriceGhs = parseCostGhs(sent.costPriceGhs === null ? null : String(sent.costPriceGhs));
        } catch (err) {
            if (!(err instanceof RetailCostError)) throw err;
            refuse(400, 'INVALID_COST_GHS', 'The cost is an amount in cedis, for example 12 or 12.50.');
        }
    }
    for (const field of ['sku', 'barcode']) if (sent[field] !== undefined) data[field] = sent[field] === null ? null : String(sent[field]).trim() || null;
    if (sent.supplierId !== undefined) data.supplierId = sent.supplierId === null ? null : String(sent.supplierId);
    return data;
}

/** Section, branch and supplier must be this business's own; another's is simply not found. */
async function checkOwn(tx, businessProfileId, data) {
    for (const [field, model, code, message] of [
        ['catalogSectionId', 'catalogSection', 'SECTION_NOT_FOUND', 'Section not found.'],
        ['locationId', 'businessLocation', 'BRANCH_NOT_FOUND', 'Branch not found.'],
        ['supplierId', 'supplier', 'SUPPLIER_NOT_FOUND', 'Supplier not found.'],
    ]) {
        if (data[field] && !await tx[model].findFirst({ where: { id: data[field], businessProfileId }, select: { id: true } })) refuse(404, code, message, { field });
    }
}

/** The figure to write, or undefined when stock is not touched. `before`: null for a new product. */
function stockToWrite({ wanted, seen, before }) {
    if (wanted === undefined) return undefined;
    if (!before) return wanted;
    if (wanted === before.stockQty || seen === wanted) return undefined;
    checkSeen(seen, before);
    return wanted;
}

function checkSeen(seen, before) {
    if (seen === undefined) refuse(400, 'STOCK_SEEN_REQUIRED', 'Open the product again before changing its stock.');
    if (seen !== before.stockQty) refuse(409, 'STOCK_COUNT_CHANGED', 'Stock changed. Reopen the product and count it again.', { stockQty: before.stockQty });
}

/**
 * What to write of the stock: the product's own figure, or the figure of each size
 * (services/sizeStock) with their sum. Nothing when it was not touched.
 */
async function stockChange(tx, { sent, body, wanted, before, variants }) {
    const sized = sizesOf(before);
    const bySize = sent.stockBySize;
    if (bySize) {
        const asked = sent.countedGroup ?? sized?.group;
        if (sized && asked === sized.group && sameSizes(body.expectedStockBySize, bySize)) {
            sizes.keepsNames(before, variants);
            return {};
        }
        const next = sizes.readSizes(bySize, { variants: variants ?? before?.variants, group: sent.countedGroup, had: sized?.group });
        if (sized) {
            if (!body.expectedStockBySize) refuse(400, 'STOCK_SEEN_REQUIRED', 'Open the product again before changing its stock.');
            if (!sameSizes(body.expectedStockBySize, sizeList(before))) {
                refuse(409, 'STOCK_COUNT_CHANGED', 'Stock changed. Reopen the product and count it again.', { stockQty: before.stockQty, stockBySize: sizeList(before) });
            }
            await sizes.refuseHeld(tx, before, next);
        } else if (before && before.stockQty !== null) {
            checkSeen(body.expectedStockQty, before);
        }
        return { stockQty: sizes.total(next), sizeStock: next };
    }
    const stockQty = stockToWrite({ wanted, seen: body.expectedStockQty, before });
    if (!sized) return stockQty === undefined ? {} : { stockQty };
    if (bySize === null || stockQty === null) return { stockQty: stockQty === undefined ? before.stockQty : stockQty, sizeStock: null };
    if (stockQty !== undefined) sizes.refuseOneFigure(before);
    sizes.keepsNames(before, variants);
    return {};
}

async function readForWork(db, { businessProfileId, productId }) {
    const id = typeof productId === 'string' && productId.length <= 64 ? productId : '';
    const product = await db.businessProduct.findFirst({ where: { id, businessProfileId }, include: WITH });
    if (product) await products.attachGhsPrices(db, [product]);
    return product;
}

/** Claims the key. The product of an earlier save with it, or null. */
async function claimKey(tx, { businessProfileId, key, hash, productId }) {
    const added = await tx.$executeRaw`INSERT INTO "ProductSave" ("businessProfileId",key,hash,"productId")
        VALUES (${businessProfileId},${key},${hash},${productId}) ON CONFLICT DO NOTHING`;
    if (added === 1) return null;
    const [row] = await tx.$queryRaw`SELECT hash,"productId" FROM "ProductSave" WHERE "businessProfileId"=${businessProfileId} AND key=${key}`;
    if (row.hash !== hash) refuse(409, 'KEY_USED', 'This was already saved with other details. Open the product again.');
    return row.productId;
}

/** The product as it was opened, its row held until the save ends. */
async function lockOpened(tx, { businessProfileId, productId, revision }) {
    const [locked] = await tx.$queryRaw`SELECT id FROM "BusinessProduct" WHERE id=${productId} AND "businessProfileId"=${businessProfileId} FOR UPDATE`;
    const before = locked ? await readForWork(tx, { businessProfileId, productId }) : null;
    if (!before) refuse(404, 'PRODUCT_NOT_FOUND', 'Product not found.');
    if (typeof revision !== 'string') refuse(400, 'REVISION_REQUIRED', 'Open the product again before saving it.');
    if (revision !== revisionOf(before)) {
        refuse(409, 'PRODUCT_CHANGED', 'Somebody changed this product after you opened it. Look at it again, then save.', { product: editorView(before) });
    }
    return before;
}

/**
 * @param business    { id, businessName, category }
 * @param actor       { id, username, isAdmin }, from the session
 * @param permissions what this person may do in the business
 * @param productId   null for a new product
 * Returns { productId, already, created }.
 */
async function saveProduct(prisma, { business, actor, permissions, productId = null, body: raw, ip = null }) {
    const body = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    const { idempotencyKey, ...content } = body;
    const key = typeof idempotencyKey === 'string' ? idempotencyKey.trim() : '';
    if (key.length < 8 || key.length > 80) refuse(400, 'KEY_REQUIRED', 'Send a key of 8 to 80 letters with each save.');
    const isNew = productId === null;
    const sent = sentIn(body);
    checkRights(sent, permissions, isNew);
    if (sent.isActive !== undefined && typeof sent.isActive !== 'boolean') refuse(400, 'INVALID_FIELD', 'Choose shown or hidden.');
    if (sent.name === null || (isNew && sent.name === undefined)) refuse(400, 'NAME_REQUIRED', 'Give it a name.', { field: 'name' });
    if (sent.priceGhs === null || (isNew && sent.priceGhs === undefined)) refuse(400, 'PRICE_REQUIRED', 'Give it a price in cedis.', { field: 'priceGhs' });
    const price = sent.priceGhs === undefined ? null : products.cleanBaseGhs(sent.priceGhs);
    const businessProfileId = business.id;

    const work = async (tx) => {
        const id = productId ?? randomUUID();
        const earlier = await claimKey(tx, { businessProfileId, key, hash: hashOf({ productId, content }), productId: id });
        if (earlier) return { productId: earlier, already: true };
        const before = isNew ? null : await lockOpened(tx, { businessProfileId, productId, revision: body.revision });

        const { stockQty: wanted, ...data } = { ...wordsAndOptions(sent, storedPictureUrls(before)), ...stockCostAndCodes(sent) };
        if (sent.isActive !== undefined) data.isActive = sent.isActive;
        products.assertMayShow(before, data);
        await checkOwn(tx, businessProfileId, data);
        await products.settleSubcategory(tx, { data, wanted: sent.subcategory, product: before, businessCategory: business.category });
        products.assertNoUsdcDeltas(before?.priceUsdc ?? null, data.variants, data.modifierGroups);
        products.assertGhsDeltas(price ?? before?.priceGhs ?? null, data.variants ?? before?.variants, data.modifierGroups ?? before?.modifierGroups);

        const stock = await stockChange(tx, { sent, body, wanted, before, variants: data.variants });
        const { stockQty } = stock;
        if (stockQty !== undefined) data.stockQty = stockQty;
        if (stock.sizeStock !== undefined) data.sizeStock = stock.sizeStock ?? Prisma.DbNull;
        if (isNew) {
            const slug = await products.generateSlug(tx, business.businessName, data.name);
            await tx.businessProduct.create({ data: { imageUrls: [], tags: [], variants: [], modifierGroups: [], ...data, id, businessProfileId, priceUsdc: null, slug } });
        } else if (Object.keys(data).length) {
            await tx.businessProduct.update({ where: { id }, data });
        }
        const name = data.name ?? before.name;
        const had = before?.stockQty ?? null;
        if (stockQty !== undefined && (stockQty !== had || stock.sizeStock)) {
            await recordStockChange(tx, 'ADJUST', {
                businessProfileId, actor, targetId: businessProfileId, ipAddress: ip,
                metadata: { productId: id, name, before: had, after: stockQty, ...(stock.sizeStock ? { sizes: { before: sizesOf(before)?.left ?? null, after: stock.sizeStock.left } } : {}) },
            });
        }
        const previousPriceGhs = before?.priceGhs ?? null;
        if (price === null || price === previousPriceGhs) return { productId: id };
        await products.setPriceRow(tx, {
            productId: id, amountGhs: price, actor: { type: actor.isAdmin ? 'ADMIN' : 'BUSINESS', id: actor.id },
            note: `merchant price (product ${isNew ? 'created' : 'edited'})`,
        });
        return { productId: id, priced: { name, priceGhs: price, previousPriceGhs } };
    };

    let done;
    try {
        done = await prisma.$transaction(work, { maxWait: 10000, timeout: 20000 });
    } catch (err) {
        products.refuseSkuTaken(err);
        if (err?.code === 'P2002') refuse(409, 'PRODUCT_CHANGED', 'Somebody saved this product at the same moment. Open it again.');
        throw err;
    }
    if (done.priced) {
        await logBusinessAudit(prisma, {
            businessProfileId, actorId: actor.id, actorName: actor.username, action: 'PRODUCT_PRICE_GHS_SET', targetType: 'BusinessProduct', targetId: done.productId,
            metadata: done.priced, ipAddress: ip,
        });
    }
    return { productId: done.productId, already: Boolean(done.already), created: isNew && !done.already };
}

module.exports = { saveProduct, readForWork, PARTS };
