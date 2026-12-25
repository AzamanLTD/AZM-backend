'use strict';

// =============================================================================
// STOCK FOR EACH SIZE of one product (owner's finding 16, December 2026).
//
//   • BusinessProduct.sizeStock is NULL (not counted by size) or
//     { group: "Size", left: { S: 3, M: 0 } }: how many are left of each choice of
//     ONE option group the customer must choose from. stockQty stays the product's
//     own figure and is always the sum; a CHECK refuses anything else, so a writer
//     that does not know about sizes fails instead of putting them out of step.
//   • What a line was bought in is its `variants` snapshot, written with the line.
//     The reservation and release triggers read it (infra/lib/sizeStockDdl.js), so an
//     order holds, sells and gives back its own size by the rules stock always had.
//   • A product with a size AND a colour is counted by one of the two, not by
//     every pair of them.
//   • The choices of the group and the sizes counted are the same names. A size is
//     renamed or taken away together with a new count, and never while an order
//     still holds some of it.
// =============================================================================

const { Prisma } = require('@prisma/client');
const { normalizeVariantGroups } = require('./storefrontProductConfigurationService');
const { MAX_STOCK_QTY } = require('./productStockDisplay');

const refuse = (status, code, message, more = {}) => { throw Object.assign(new Error(message), { status, statusCode: status, code, ...more }); };

/** { group, left } when the product is counted by size, else null. */
const sizesOf = (product) => (product?.sizeStock && typeof product.sizeStock.left === 'object' ? product.sizeStock : null);

/** The size a selection names, or null. */
const chosenSize = (product, selection) => {
    const chosen = selection?.[sizesOf(product)?.group];
    return typeof chosen === 'string' ? chosen : null;
};

/** What is counted: a product, or one size of it. */
const stockKey = (productId, size = null) => (size === null ? productId : `${productId}\u0000${size}`);

/** The groups a customer must choose one from: these can be counted. */
const countable = (variants) => normalizeVariantGroups(variants).filter((group) => group.required && group.options.length > 0);

/** [{ name, left }] in the order the sizes are sold in, or null. */
function sizeList(product) {
    const sizes = sizesOf(product);
    if (!sizes) return null;
    const names = Object.keys(sizes.left);
    const order = normalizeVariantGroups(product.variants).find((group) => group.name === sizes.group)?.options.map((option) => option.name) ?? [];
    const place = (name) => (order.includes(name) ? order.indexOf(name) : order.length);
    return names.sort((a, b) => place(a) - place(b)).map((name) => ({ name, left: sizes.left[name] }));
}

const sameSizes = (a, b) => {
    const text = (list) => JSON.stringify([...list].map(({ name, left }) => [name, left]).sort());
    return Array.isArray(a) && Array.isArray(b) && text(a) === text(b);
};

/** What the shop typed, checked against the choices the product will have. */
function read(input, { variants, group: wanted, had }) {
    const groups = countable(variants);
    const named = (name) => groups.find((one) => one.name === name);
    const group = wanted ? named(wanted) : named(had) ?? (groups.length === 1 ? groups[0] : null);
    if (!group) refuse(400, 'SIZES_NOT_COUNTABLE', groups.length > 1 ? `Choose what to count: ${groups.map((one) => one.name).join(' or ')}.` : 'Give the product its sizes first.');
    if (!Array.isArray(input)) refuse(400, 'SIZES_INVALID', 'Say how many you have of each size.');
    const left = {};
    for (const one of input) {
        if (!group.options.some((option) => option.name === one?.name) || Object.hasOwn(left, one.name)) refuse(400, 'SIZES_INVALID', 'Count each size of this product once.');
        if (!Number.isInteger(one.left) || one.left < 0 || one.left > MAX_STOCK_QTY) refuse(400, 'SIZES_INVALID', `How many of ${one.name}? A whole number, 0 or more.`);
        left[one.name] = one.left;
    }
    const missing = group.options.find((option) => !Object.hasOwn(left, option.name));
    if (missing) refuse(400, 'SIZES_INVALID', `Say how many you have of ${missing.name}.`);
    if (total({ left }) > MAX_STOCK_QTY) refuse(400, 'SIZES_INVALID', 'That is more than can be counted here.');
    return { group: group.name, left };
}

const total = (sizes) => Object.values(sizes.left).reduce((sum, left) => sum + left, 0);

/** An order may still hold a size that would no longer be counted. */
async function refuseHeld(tx, product, next) {
    const { group } = sizesOf(product);
    const held = await tx.$queryRaw`SELECT DISTINCT variants->>${group}::text AS size FROM "BusinessOrderItem" WHERE "productId"=${product.id} AND "stockReserved"`;
    const lost = held.find((line) => line.size !== null && !(next.group === group && Object.hasOwn(next.left, line.size)));
    if (lost) refuse(409, 'SIZE_HELD', `Some of ${lost.size} are set aside for orders. Hand those over or cancel them first.`);
}

/** The options changed and no new count came with them: only when the counted names stay the same. */
function keepsNames(product, variants) {
    const sizes = sizesOf(product);
    if (!sizes || variants === undefined) return;
    const names = countable(variants).find((group) => group.name === sizes.group)?.options.map((option) => option.name) ?? [];
    if (names.length !== Object.keys(sizes.left).length || names.some((name) => !Object.hasOwn(sizes.left, name))) {
        refuse(409, 'SIZES_NEED_COUNT', 'This product is counted by size. Say how many there are of each size when you change them.');
    }
}

/** For a writer of one figure only (a stock count, the older correction). */
function refuseOneFigure(product) {
    if (sizesOf(product)) refuse(409, 'COUNTED_BY_SIZE', `${product.name ?? 'This product'} is counted by size. Change the figure of each size in the product.`);
}

/**
 * Units into (above zero) or out of one size, with the product's own figure. The
 * caller's transaction. False when there are too few, or no such size.
 */
async function changeSize(tx, { productId, size, units, onSale = false }) {
    const sale = onSale ? Prisma.sql`AND "isActive" AND "isAvailable"` : Prisma.empty;
    const changed = await tx.$executeRaw`UPDATE "BusinessProduct" SET "stockQty"="stockQty"+${units}::int,"updatedAt"=clock_timestamp() AT TIME ZONE 'UTC',
        "sizeStock"=jsonb_set("sizeStock",ARRAY['left',${size}::text],to_jsonb(("sizeStock"->'left'->>${size}::text)::int+${units}::int))
        WHERE id=${productId} AND ("sizeStock"->'left'->>${size}::text)::int+${units}::int>=0 ${sale}`;
    return changed === 1;
}

module.exports = { sizesOf, chosenSize, stockKey, sizeList, sameSizes, readSizes: read, total, refuseHeld, keepsNames, refuseOneFigure, changeSize };
