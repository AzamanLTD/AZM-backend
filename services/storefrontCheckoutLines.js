'use strict';

// =============================================================================
// Storefront order lines: what a configured item costs and whether it is in
// stock. Used by both online order routes (routes/storefrontRoutes.js:
// POST /:id/checkout and POST /:id/order).
//
// PRICE. A line's unit price is the product's own price plus the price change
// of every size/colour and add-on the customer picked, read from the product
// row on the server. The client never sends a price, and anything it sends
// beside the selection is ignored. The sum is exact Prisma.Decimal arithmetic
// (storefrontProductConfigurationService.configuredUnitPriceExact); it never
// passes through a JS number on the way to a money column.
//
// SELECTION. The picked options must exist on the product
// (validateConfiguredProduct). The normalized selection is kept on the line
// twice: as the line's "variants" JSONB snapshot (column installed by
// infra/install-retail-checkout-integrity.js, not declared in Prisma, so it is
// written with raw SQL in the same transaction), and in the line's name
// ("Tee — Size: Large · Colour: Black") so every order reader shows it.
//
// STOCK. A product whose stockQty is NULL is not tracked and never refused. A
// tracked product (stockQty set, 0 included) cannot be ordered beyond what is
// on hand. Two layers:
//   1. A pre-check here, summed per product across the cart's lines, so the
//      customer gets a clear 409 INSUFFICIENT_STOCK naming the products.
//   2. The authority: the BEFORE INSERT trigger azaman_retail_reserve_stock on
//      BusinessOrderItem (infra/install-retail-checkout-integrity.js). It locks
//      the product row (FOR UPDATE), refuses if stock < quantity, and
//      decrements in the same transaction as the order. Two customers racing
//      for the last unit serialize on that row lock; the loser's whole order
//      rolls back and is answered with the same 409 (insufficientStockFromError).
//   The hold is given back by azaman_retail_release_stock when the order is
//   cancelled or refunded before it was delivered.
// =============================================================================

const {
  validateConfiguredProduct,
  configuredUnitPriceExact,
  normalizedSelection,
  selectionLabel,
  selectedGhsDeltas,
} = require('./storefrontProductConfigurationService');
const { Prisma } = require('@prisma/client');

const INSUFFICIENT_STOCK_CODE = 'INSUFFICIENT_STOCK';
const NAME_MAX = 200;

// One order line from a product row and the customer's selection.
// Returns { error, code } or the priced line.
function priceConfiguredLine(product, selected, quantity) {
  const validation = validateConfiguredProduct(product, selected);
  if (validation.error) return { error: validation.error, code: 'INVALID_PRODUCT_OPTIONS' };

  const selection = normalizedSelection(product, selected);
  const unitPrice = configuredUnitPriceExact(product, selection);
  if (unitPrice.isNegative()) {
    return { error: `The options chosen for ${product.name} make its price negative.`, code: 'INVALID_PRODUCT_OPTIONS' };
  }
  const label = selectionLabel(selection);
  return {
    error: null,
    selection,
    label,
    name: String(label ? `${product.name} — ${label}` : product.name).slice(0, NAME_MAX),
    quantity,
    unitPrice,
    lineTotal: unitPrice.times(quantity),
  };
}

// The same line priced in cedis, for a cedi order (currency 'GHS'). The base is
// the merchant's own confirmed cedi price (BusinessPrice, resolved by the
// caller; never a conversion of priceUsdc), plus each picked option's own cedi
// price change (selectedGhsDeltas). Exact 2dp Decimals.
// Returns { error, code } or the priced line with unitPriceGhs / lineTotalGhs
// (unitPrice / lineTotal are null: the USDC columns stay empty on a cedi line).
function priceConfiguredGhsLine(product, selected, quantity, baseGhs) {
  const validation = validateConfiguredProduct(product, selected);
  if (validation.error) return { error: validation.error, code: 'INVALID_PRODUCT_OPTIONS' };
  if (baseGhs === null || baseGhs === undefined) {
    return { error: `${product.name} has no confirmed price in cedis yet.`, code: 'GHS_PRICE_UNAVAILABLE' };
  }
  const selection = normalizedSelection(product, selected);
  const options = selectedGhsDeltas(product, selection);
  if (options.error) {
    return {
      error: `The option ${options.option} on ${product.name} has no price in cedis yet.`,
      code: options.error,
    };
  }
  const unitPriceGhs = options.deltas
    .reduce((sum, d) => sum.plus(d), new Prisma.Decimal(String(baseGhs)))
    .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
  if (unitPriceGhs.lte(0)) {
    return { error: `The options chosen for ${product.name} leave nothing to pay.`, code: 'INVALID_PRODUCT_OPTIONS' };
  }
  const label = selectionLabel(selection);
  return {
    error: null,
    selection,
    label,
    name: String(label ? `${product.name} — ${label}` : product.name).slice(0, NAME_MAX),
    quantity,
    unitPrice: null,
    lineTotal: null,
    unitPriceGhs,
    lineTotalGhs: unitPriceGhs.times(quantity),
  };
}

// Tracked products the lines ask for more of than is on hand, summed per
// product (one product can sit on several lines with different options).
// `takeable` (productId -> units): in orders others may take over
// (services/itemHold), so they count as there.
function stockShortfalls(productsById, lines, takeable = new Map()) {
  const requested = new Map();
  for (const line of lines) {
    requested.set(line.productId, (requested.get(line.productId) || 0) + line.quantity);
  }
  const shortfalls = [];
  for (const [productId, quantity] of requested.entries()) {
    const product = productsById.get(productId);
    if (!product || product.stockQty === null || product.stockQty === undefined) continue;
    if (quantity > product.stockQty + (takeable.get(productId) || 0)) {
      shortfalls.push({
        productId,
        name: product.name,
        requested: quantity,
        available: Math.max(0, product.stockQty),
      });
    }
  }
  return shortfalls;
}

// The reservation trigger refuses with "INSUFFICIENT_STOCK:<productId>:<stock>".
// Prisma surfaces it inside the error message; anything else is not ours.
function insufficientStockFromError(err) {
  const text = `${err?.message || ''} ${err?.meta?.message || ''}`;
  const match = /INSUFFICIENT_STOCK:([0-9A-Za-z_-]+):(-?\d+)/.exec(text);
  if (!match) return null;
  return { productId: match[1], available: Math.max(0, parseInt(match[2], 10)) };
}

function insufficientStockResponse(res, shortfalls) {
  const names = shortfalls.map(s => s.name).filter(Boolean);
  return res.status(409).json({
    success: false,
    code: INSUFFICIENT_STOCK_CODE,
    message: names.length
      ? `Not enough stock for: ${names.join(', ')}.`
      : 'Not enough stock for one of these items.',
    items: shortfalls,
  });
}

// Write each line's selection snapshot. The returned lines are matched to the
// requested ones by (productId, name): the name carries the selection label,
// so two lines that share both also share the same selection.
async function recordLineSelections(tx, order, lines) {
  const byKey = new Map(lines.map(line => [`${line.productId}\u0000${line.name}`, line.selection]));
  for (const item of order.items || []) {
    const selection = byKey.get(`${item.productId}\u0000${item.name}`) || {};
    item.variants = selection;
    if (Object.keys(selection).length === 0) continue;
    await tx.$executeRaw`
      UPDATE "BusinessOrderItem"
      SET variants = ${JSON.stringify(selection)}::jsonb
      WHERE id = ${item.id}
        AND "orderId" = ${order.id}
    `;
  }
  return order;
}

module.exports = {
  INSUFFICIENT_STOCK_CODE,
  priceConfiguredLine,
  priceConfiguredGhsLine,
  stockShortfalls,
  insufficientStockFromError,
  insufficientStockResponse,
  recordLineSelections,
};
