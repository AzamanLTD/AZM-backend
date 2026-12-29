'use strict';

// =============================================================================
// §r42 — STOREFRONT ORDER DURABLE IDENTITY (shared boundary primitives)
// =============================================================================
// Single source of truth for the storefront order idempotency contract that
// docs/retail-checkout-integrity.md established for POST /checkout and that
// now also covers POST /order:
//
//   • The client key is NEVER used as a global identifier. The durable
//     identity is (businessProfileId, customerId, scopedIdempotencyKey)
//     where the scoped key is `v1:<business>:<user>:sha256(clientKey)` —
//     a key minted by one customer can never address another customer's
//     operation, and a key never crosses businesses.
//   • Every request carries an exact fingerprint (sha256 of the canonical
//     request, stable-key JSON, raw client values — no cosmetic coercion).
//     Persisted on BusinessOrder.idempotencyRequestHash. A replay of the
//     SAME request returns the SAME logical order; ANY materially different
//     reuse of a key fails closed with 409.
//   • The identity is DB-ENFORCED: composite unique on
//     (businessProfileId, customerId, idempotencyKey) — installed by
//     prisma/migrations/20260829_retail_checkout_integrity, mirrored by
//     infra/install-retail-checkout-integrity.js at boot, and declared in
//     prisma/schema.prisma so `prisma db push` converges to the same shape.
//     Concurrent same-identity requests arbitrate on the constraint: one
//     winner; losers converge only via the fingerprint-checked replay path.
// =============================================================================

const crypto = require('crypto');

function stableJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`;
}

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function scopedIdempotencyKey(businessProfileId, userId, clientKey) {
  return `v1:${businessProfileId}:${userId}:${sha256(String(clientKey)).slice(0, 48)}`;
}

// Cart checkout fingerprint — exact raw client values (order-preserving items,
// variants, notes, payment mode). Byte-identical to the original boundary
// implementation (docs/retail-checkout-integrity.md).
function checkoutFingerprint(body) {
  const material = {
    items: (body.items || []).map(item => ({
      productId: item.productId,
      quantity: item.quantity,
      notes: item.notes ?? null,
      variants: item.variants ?? {},
    })),
    customerNotes: body.customerNotes ?? null,
    deliveryNotes: body.deliveryNotes ?? null,
    paymentMode: String(body.paymentMode || 'DIRECT').toUpperCase(),
  };
  // Private quotes are redeemed exactly once, inside the order transaction.
  // Bind their reviewed total too. Older carts keep the same fingerprint.
  if (body.cartOfferId != null) {
    material.cartOfferId = body.cartOfferId;
    material.expectedTotalGhs = body.expectedTotalGhs;
    material.currency = body.currency;
  }
  // A promotion code changes the money, so it belongs to the identity. Only
  // when one was sent, which keeps a code-less request's hash byte-identical
  // to before (an in-flight retry still converges).
  const promotionCode = body.promotionCode == null ? '' : String(body.promotionCode).trim().toUpperCase();
  if (promotionCode !== '') material.promotionCode = promotionCode;
  // Pickup or delivery, and which saved address, decide what is handed over
  // and where. Same rule: only when sent, so older requests keep their hash.
  const fulfilment = body.fulfilment == null ? '' : String(body.fulfilment).trim().toUpperCase();
  if (fulfilment !== '') material.fulfilment = fulfilment;
  if (body.addressId != null && String(body.addressId) !== '') material.addressId = String(body.addressId);
  if (body.locationId != null && String(body.locationId) !== '') material.locationId = String(body.locationId);
  return sha256(stableJson(material));
}

// Single-item /order fingerprint — same discipline as the cart fingerprint:
// every parameter that determines the created order, as sent by the client.
function orderFingerprint(body) {
  const material = {
    productId: body.productId,
    quantity: body.quantity,
    customerNotes: body.customerNotes ?? null,
    deliveryNotes: body.deliveryNotes ?? null,
  };
  // Currency is material to the money, so it belongs to the durable identity:
  // without it, a retry that switched currency would be read as an exact replay
  // and the customer would silently receive the original order's currency.
  //
  // Included ONLY when the caller actually chose one, which keeps the hash of a
  // legacy (currency-less) request byte-identical: an in-flight retry issued
  // before this change still converges instead of failing closed with a 409.
  const currency = body.currency == null ? null : String(body.currency).trim().toUpperCase();
  if (currency !== null) material.currency = currency;
  // The chosen options decide the price and what is shipped, so they are
  // material too. Same rule as currency: only when the caller sent some, so a
  // request without options keeps its earlier hash.
  if (body.variants && typeof body.variants === 'object' && Object.keys(body.variants).length > 0) {
    material.variants = body.variants;
  }
  // Pickup or delivery and the saved address, only when sent (as for the cart).
  const fulfilment = body.fulfilment == null ? '' : String(body.fulfilment).trim().toUpperCase();
  if (fulfilment !== '') material.fulfilment = fulfilment;
  if (body.addressId != null && String(body.addressId) !== '') material.addressId = String(body.addressId);
  if (body.locationId != null && String(body.locationId) !== '') material.locationId = String(body.locationId);
  return sha256(stableJson(material));
}

// Find the order that owns this durable identity (business + customer +
// scoped key), with its persisted request fingerprint.
async function findExistingByScopedKey(prisma, businessProfileId, customerId, idempotencyKey) {
  if (!idempotencyKey) return null;
  const rows = await prisma.$queryRaw`
    SELECT id, "orderRef", status, "idempotencyRequestHash"
    FROM "BusinessOrder"
    WHERE "businessProfileId" = ${businessProfileId}
      AND "customerId" = ${customerId}
      AND "idempotencyKey" = ${idempotencyKey}
    LIMIT 1
  `;
  return rows[0] || null;
}

// A found order is an exact replay ONLY if the persisted fingerprint matches
// this request's. A NULL persisted hash (a legacy row that predates
// fingerprints) replays idempotently — those rows predate the scoped-key
// boundary too and are only reachable through their own legacy paths.
const isExactReplay = (existing, requestHash) =>
  !existing.idempotencyRequestHash || existing.idempotencyRequestHash === requestHash;

module.exports = {
  stableJson,
  sha256,
  scopedIdempotencyKey,
  checkoutFingerprint,
  orderFingerprint,
  findExistingByScopedKey,
  isExactReplay,
};
