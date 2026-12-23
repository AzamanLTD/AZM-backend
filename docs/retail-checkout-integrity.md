# Retail checkout integrity

This document records the contract implemented by the accumulated retail checkout batch.

## Checkout boundary

`POST /api/storefront/:businessProfileId/checkout` remains the canonical order-creation endpoint. The integrity boundary is mounted immediately before the existing storefront router so the existing pricing, escrow, notification, analytics, and order transaction remain the single financial implementation.

`POST /api/storefront/:businessProfileId/order` (single-item legacy endpoint) is mounted under the same boundary with the same contract: scoped key, exact request fingerprint (`productId`, `quantity`, notes), 409 on any materially different key reuse. The single-item fingerprint lives in `utils/storefrontOrderIdentity.js` alongside the shared scoped-key and lookup primitives.

Production checkout is fail-closed until the boot-time schema convergence guard reports ready. The Prisma schema now declares the authoritative shape itself (`BusinessOrder.idempotencyRequestHash` + the scoped composite unique), so `prisma db push` converges to the identity contract directly instead of recreating the legacy global idempotency uniqueness constraint; the convergence installer remains in place as a self-healing mirror.

### Request

```json
{
  "items": [
    {
      "productId": "...",
      "quantity": 1,
      "notes": "optional",
      "variants": { "Size": "Large" }
    }
  ],
  "customerNotes": "optional",
  "deliveryNotes": "optional",
  "paymentMode": "DIRECT",
  "idempotencyKey": "client-generated-key"
}
```

The backend validates every product against the authenticated business, rejects unavailable products, validates quantity bounds, and validates every selected variant dimension/value against the authoritative `BusinessProduct.variants` definition.

## Idempotency

Client keys are never used as global identifiers. The boundary derives a server-scoped key from:

`businessProfileId + authenticated customerId + SHA-256(clientKey)`

A request fingerprint covers product IDs, quantities, notes, variants, payment mode, and checkout notes. Reusing the same key with different cart contents returns `409` instead of silently replaying the wrong order.

The migration (and now the Prisma schema) enforces a database-level composite uniqueness constraint on `(businessProfileId, customerId, idempotencyKey)`. The single-item `/order` endpoint stores the same scoped identity, so a client key sent to both storefront order endpoints addresses one logical namespace: cross-route reuse with different payload always fails closed (409). If concurrent requests race, the legacy transaction's unique violation is converted back into an idempotent response after the losing transaction has rolled back.

The runtime convergence installer repeats the critical DDL after `db push`, and the readiness gate blocks checkout until that installer succeeds. This prevents a partially converged production database from accepting financial checkout traffic.

## Variant snapshots and option pricing

Selected variants are persisted as JSONB on `BusinessOrderItem`. The snapshot is immutable checkout metadata: product pricing and availability remain server-authoritative, while the exact customer selection is retained for fulfillment, customer history, and dispute evidence. The line's `name` also carries the selection (`Tee — Size: Large · Extras: Gift wrap`), so every order reader shows what was chosen.

A line's unit price is the product price plus the price change of every chosen size/colour and add-on, read from `BusinessProduct.variants` / `modifierGroups` on the server and summed as exact decimals (`services/storefrontCheckoutLines.js`). The client never sends a price. Pricing, the line rows, the snapshot and the stock hold are written in one transaction by the handler in `routes/storefrontRoutes.js`; the boundary no longer re-prices a committed order afterwards. `POST /:businessProfileId/order` takes the same `variants` object and writes one order line too. A cedi (`currency: 'GHS'`) order refuses options that change the price with `422 GHS_OPTION_PRICE_UNAVAILABLE`, as the till and cedi tabs do.

## Inventory authority

Tracked products (`stockQty IS NOT NULL`, 0 included) are reserved atomically when an order line is inserted, i.e. when the order is committed, the same moment the till takes stock. The database row is locked during the reservation, so concurrent checkouts cannot both consume the same stock. An insufficient-stock reservation aborts the enclosing checkout transaction. Before writing, the handler also sums each product's quantity across the cart and refuses an order larger than the stock on hand; both refusals answer `409` with `code: 'INSUFFICIENT_STOCK'` and `items: [{ productId, name, requested, available }]`.

When an order transitions into `CANCELLED` or `REFUNDED` before it was delivered (`deliveredAt` NULL, not ending from `DELIVERED` or `COMPLETED`), its outstanding stock reservations are returned exactly once. After delivery the goods have left, so the reservation is closed without restocking. Untracked products remain unchanged. This keeps inventory authority in the backend/database rather than trusting the client cart.

`stockQty` has no default (since 2026-12-07): a new product is untracked until the merchant enters a count. Owner decision 2026-12-07: existing products are untracked until counted too, so the installer, once (in the same block that drops the default), sets `stockQty` to NULL on every product still at 0 that no stock count counted. Positive counts, and zeros a stock count produced, are kept.

## Out of stock on the public shelf

Tracking is per product: `PATCH /api/business-os/retail/products/:id/barcode` with `stockQty: null` turns it off, a whole number turns it on at that count (anything else is `400 INVALID_STOCK_SETTING`). The same route takes `outOfStockDisplay`, the owner's choice for a tracked product at zero: `SHOW_SOLD_OUT` (default) keeps it listed with `soldOut: true` and checkout refuses it with `INSUFFICIENT_STOCK`; `HIDE` leaves it off the public shelf until stock returns. The storefront products read, the public menu, the public product list and the marketplace business page all apply it (`services/productStockDisplay.js`); untracked products are never hidden. The discovery feed leaves out every tracked product at zero, whichever the choice. The column is CHECK-constrained to the two values by the installer.

## Order history

The customer-facing frontend already uses the `/me/orders` contract, so the backend provides it directly:

- `GET /api/storefront/me/orders?limit=20&status=PAID&cursor=...`
- `GET /api/storefront/me/orders/:orderId`

The list is cursor-paginated and supports the canonical `BusinessOrderStatus` values. Invalid filters/cursors are rejected rather than silently falling back to the first page. Both endpoints scope queries to the authenticated customer ID, so an order ID alone cannot be used to retrieve another customer's order.

Business-scoped equivalents are also available:

- `GET /api/storefront/:businessProfileId/orders`
- `GET /api/storefront/:businessProfileId/orders/:orderId`

All order-history responses include complete multi-item line items and their persisted variant snapshots.

## Deployment convergence

The historical migrations remain the source-of-record for database evolution:

- `prisma/migrations/20260829_retail_checkout_integrity/migration.sql`
- `prisma/migrations/20260829_retail_inventory_reservations/migration.sql`
- `prisma/migrations/20261207170000_retail_stock_release_and_untracked_default/migration.sql`

`infra/install-retail-checkout-integrity.js` mirrors the required additive/repair statements because production currently converges with `prisma db push`. The installer is executed during boot and the checkout readiness gate fails closed until it succeeds.
