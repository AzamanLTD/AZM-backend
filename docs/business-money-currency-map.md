# Business money: currency map and the order-currency contract

Status: design record, kept current. Written 2026-11-15, when the backend refused every
till sale. Updated 2026-11-28: the order-currency contract it proposed now exists for
orders, order lines, dine-in tabs and the business ledger, and the till records cash
sales in cedis. Sections that describe the earlier state say so. The schema changes
arrive through the release overlay installers; this document changes nothing in
production by itself.

## Where things stand (2026-11-28)

| Surface | State |
|---|---|
| `BusinessOrder` | `currency` (`GHS` / `USDC` / NULL for legacy), `amountGhs` `Decimal(20,2)`, nullable `amountUsdc`. Pairing enforced by CHECKs in `prisma/sql/2026-11-15-business-order-currency-contract.sql`. |
| `BusinessOrderItem` | `unitPriceGhs` / `lineTotalGhs` `Decimal(20,2)` for a cedi line; `unitPrice` / `lineTotal` (USDC) are nullable and empty on a cedi line. Exactly one pair per line, enforced by CHECKs in `prisma/sql/2026-11-28-business-order-item-currency-contract.sql`. |
| `DineInTab`, `DineInTabItem`, `BusinessInvoice`, `BusinessLedgerEntry` | Native-GHS carriers and CHECKs in `prisma/sql/2026-11-16-dine-in-currency-contract.sql`. A cedi ledger row has `currency: 'GHS'`, `amount` NULL and the cedis in `amountGhs`. |
| Till (POS) sale | **Cash, in cedis, once the owner opens it.** `POS_SETTLEMENT_CONTRACT = { enabled: true, orderCurrency: 'GHS' }` in `services/businessOS/posOrderService.js`, and the owner's switch `GlobalSettings.posCashTillEnabled` (installed off, no writer in the API). |
| `AZM`, `SPLIT` at the till | Refused permanently (`POS_PAYMENT_METHOD_UNSUPPORTED`). |
| `BusinessTaxPreset` | `currency` (`GHS` / `USDC` / NULL = not stated) for a flat amount. |

### What a till cash sale records

`POST /api/business-os/pos/order` (and its alias `POST /pos/cash-sale`), in one
serializable transaction:

1. **Order**: `currency: 'GHS'`, `amountGhs` = subtotal + tax to the pesewa,
   `amountUsdc: null`, `paymentMethod: 'CASH'`, `status: 'COMPLETED'`, and
   `customerId: null`: a walk-in sale belongs to no one.
2. **Lines**: `unitPriceGhs` and `lineTotalGhs` from the merchant's confirmed cedi price
   (`BusinessPrice`, resolved by `businessPriceService.resolveEffectiveGhsPrices`).
   `unitPrice` and `lineTotal` stay NULL. The database refuses a quantity below 1
   (`ck_businessorderitem_quantity_positive`).
3. **Ledger**: one `INCOME` / `SALES` row, `currency: 'GHS'`, `amount: null`,
   `amountGhs` = the order total, `sourceType: 'POS_SALE'`.
4. **Stock**: tracked product stock and recipe ingredients are decremented.

Rules the service holds to:

- **No USDC fallback and no conversion.** `BusinessProduct.priceUsdc` is not read. If any
  line has no eligible cedi price the whole sale is refused with `GHS_PRICE_UNAVAILABLE`
  (422), naming the products, and nothing is written.
- **A walk-in sale belongs to no one.** `customerId` is NULL, so the sale is in no
  customer's order history, counts as no customer in analytics, and cannot be
  reviewed. It used to be recorded against the cashier, who could then post a
  "verified purchase" review of their own business. A sale that names a `customerId`
  is refused (`POS_VALIDATION_ERROR`, nothing written) until a customer-consent flow
  exists: a cashier must not be able to put a purchase on someone's account.
- **Every new sale needs an idempotency key**: a string of 1 to 128 visible characters,
  no spaces. It is looked up within the business only, among its till sales (a storefront
  order that carries the same key is not replayed as a till sale). The database holds a walk-in
  sale to exactly once per (business, key) with the partial unique index
  `BusinessOrder_walkIn_businessProfileId_idempotencyKey_key`.
- **Tax** is every default tax preset of the business, oldest first, on the cedi
  subtotal, each line rounded HALF_UP to the pesewa (`services/businessOS/saleTax.js`):
  the same rule as the dine-in cash close. A percentage applies to every sale. A flat
  preset with a `currency` applies only to a sale in that currency; on any other sale
  the response's `taxLines` lists it with `applied: false` and the reason. A flat preset
  with no currency (every one written before the column, and every one the portal
  writes until it has a field for it) applies as it always did, in the sale's currency,
  and its line says `currencyAssumed: true` in the response and the ledger row. The
  preset service keeps one default per business, so "every default" differs only for
  older rows with several defaults.
- **Till sales are nobody's purchase.** Every till sale has an `orderRef` starting
  `POS-` (`src/lib/tillOrder.js`). Production holds old till sales recorded against the
  cashier; such an order is kept out of a customer's own order history (`/my-orders`,
  the storefront's `/me/orders` and per-business order lists, and their detail reads),
  cannot be reviewed, and counts as a walk-in, not a customer, in customer analytics.
  The storefront's order figures leave till sales out. No data is changed.
- **Cash received and change** are stored in `BusinessOrder.cashReceived` /
  `cashChange`. Those columns carry no currency of their own: they are in the order's
  currency, so on a GHS order they are cedis, exact to the pesewa. Cash with more than
  two decimals is refused. Read them through `readOrderCash`
  (`src/lib/businessOrderCurrency.js`).
- **No platform fee.** The cash goes from the customer to the merchant's drawer; Azaman
  never holds it. No fee, escrow, wallet movement or profit-log row is written, the same
  as the dine-in cash close.
- **No tip.** `BusinessOrder` has no tip column, so a tip could only be folded into the
  sale total and booked as sales income. A tip is refused (`POS_TIP_UNSUPPORTED`).
- **No variants or add-ons.** Option price deltas are USDC numbers with no confirmed cedi
  counterpart. A line that selects one is refused (`GHS_OPTION_PRICE_UNAVAILABLE`).
- **The contract is code, plus the owner's switch, plus an installed schema.** The till
  reads `GlobalSettings.posCashTillEnabled` on every sale (off by default; anything that
  cannot answer means closed) and checks that the cedi line columns exist. Until the
  release overlay has run and the owner has opened the till, a new sale is refused with
  `POS_SETTLEMENT_NOT_ENABLED` and nothing is written. `GET /api/business-os/pos/settlement`
  reports the same answer, so a client asks instead of assuming.

### Release step

`infra/install-business-currency-overlay.js` (already in `npm run release`) applies both
order-currency SQL files: the order contract and the order-line contract. It also
installs the till switch (off), a nullable `BusinessOrder.customerId`, the walk-in key
index, the line quantity CHECK and `BusinessTaxPreset.currency`. It must run before this
code serves traffic. Prisma selects every declared column, so until `unitPriceGhs` /
`lineTotalGhs` exist every order-line read fails, not only a till sale.

Every statement asks the catalogue first, so a re-run takes no lock and scans nothing.
A constraint counts as in place only with the same body: `pg_get_constraintdef` is
compared with the body Postgres words for this release on an empty temporary copy of
the table. A same-named constraint with another body stops the release before anything
changes, naming both; it is not replaced automatically, because the one in place may be
stricter on purpose. The walk-in key index is built `CONCURRENTLY` (order writes go on),
and an invalid one left by a failed build is dropped and built again. The quantity and
tax-currency CHECKs are added `NOT VALID` and then validated; if old rows break one, it
stays in force for new rows, the installer warns, and the next release validates it.

### Rollback

An older version cannot read what the till writes:

- a cedi line has no `unitPrice` / `lineTotal`, and every version before #419 requires
  the USDC line price, so an order page that lists a cedi sale's lines fails;
- a walk-in sale has no customer, and every version before the one that made
  `BusinessOrder.customerId` nullable (#419 and #427 included) requires
  `BusinessOrder.customer`, so every order list or page that includes a walk-in sale
  fails.

No USDC price is invented to make those rows readable: a cedi sale has none. So:

1. **Close the till before any rollback**: set `GlobalSettings.posCashTillEnabled` to
   false, so no new cedi or walk-in sale is written while the old version is deployed.
2. **Once a cedi sale or a walk-in sale exists, roll forward, not back.** Fix the fault
   in a new release. Going back breaks the order pages that hold those sales for as long
   as the old version runs.

Before the first such sale, a rollback is safe: the columns and constraints this
release adds are all additive and the old code does not read them.

## The merchant's price is in cedis (2026-12-07)

Owner rule: cedis are authoritative, and a store owner never sees or enters USDC.

- **Where the price is set.** `POST` / `PATCH /api/business/products` take `priceGhs`
  (an exact 2dp string; a JSON number only when its decimal text is already exact).
  `PUT /api/business-os/products/:productId/price-ghs` sets one price and
  `POST /api/business-os/products/price-ghs/bulk` sets up to 200 at once, all or
  nothing. All need `restaurant.menu.manage` or `retail.manage`, the rights that guard
  product edits, and each change writes a business audit row
  (`PRODUCT_PRICE_GHS_SET`, `PRODUCT_PRICES_GHS_BULK_SET`).
- **Confirmation.** The price a merchant types is their confirmation: the
  `BusinessPrice` row is written by `setPrice` with `confirm: true`, the person's
  user id and the time (`BUSINESS`, or `ADMIN` for an admin looking in on the
  business), in the same transaction as the product write. It is eligible at once for
  the till, the storefront cedi checkout and the menus. `confirmPrice` stays for its
  own case: an unconfirmed `MIGRATION` row that a person confirms later. A merchant
  entry supersedes such a row (it is archived).
- **`priceUsdc` is optional** and NULL on a product priced only in cedis, never 0 and
  never converted from the cedi price. Every USDC charging path refuses such a product
  with `USDC_PRICE_UNAVAILABLE`: the storefront order and cart checkouts (422) and a
  USDC dine-in tab. A product with no USDC price may not carry USDC option prices
  (`USDC_OPTION_PRICE_WITHOUT_BASE`), so no USDC charge can be built from options
  alone. Column change: `infra/install-marketplace-discovery-overlay.js` (release and
  boot) and `prisma/migrations/20261207140000_business_product_price_usdc_optional`.
- **Option cedi prices** (`priceDeltaGhs` on a size or add-on) are now kept by the
  product write path as exact 2dp strings and checked with `validateGhsDeltas` against
  the item's cedi price. The till and cedi dine-in tabs still refuse a selection that
  carries one (`GHS_OPTION_PRICE_UNAVAILABLE`): charging them is the cedi checkout work.

## Positioning this document is written against (owner-stated, 2026-11-15)

The customer app and the web portals are **local-fiat-first**. They run with no USDC
anywhere; USDC is an optional extra, not the primary rail, and the portals are **not**
required to produce a USDC reading.

This is not an aspiration — it is already the backend's behaviour, and the money PRs are
the source of truth for it:

| Backend PR | What it establishes |
|---|---|
| #369 (financial core) | The headline is the **authoritative native-GHS balance only**, exact, no `≈`. The earlier combined `nativeGhs + availableUsdc × rate` formula is **superseded**; the USDC figure is an *estimate beneath* the GHS headline. A missing FX rate must never blank the GHS headline. Pinned: native 100 GHS + 500 USDC at rate 10 ⇒ `100 GHS`, never a combined figure. |
| #381 | Native-GHS settlement for Moolre collections, flag-gated and OFF. |
| #382 / #392 | Native-GHS withdrawal leg, shortfall funding planner, bank beneficiaries. |
| #380 | Dust settlements refused outright: `0.00` GHS can never pay out. |
| #399 | Reconciles security, financial-correctness and native-GHS onto one main base. |

**Consequence for the order contract.** GHS is the canonical transactional currency; USDC
is a secondary, optional rail recorded separately. Therefore:

1. A GHS sale is recorded as exact native GHS — never as a USDC field, and never as a
   "GHS equivalent" valuation.
2. No portal may be required to show a USDC figure for the feature to work, and no GHS
   total may be derived from a USDC amount for spendable display.
3. Where a USDC equivalent *is* shown, it is labelled an estimate and never folded into a
   GHS headline, total, receipt or report.
4. A report that sums USDC amounts while claiming to report a business's takings is wrong
   for a GHS-first product, not merely imprecise.

## The finding this document was written to record (state on 2026-11-15)

This section is history: it is what made the contract necessary. The table above is the
current state.

On 2026-11-15 the backend had exactly **one** native-GHS primitive and **zero** GHS
transactional records. Verified against `prisma/schema.prisma` as it was then:

| Model | Money field | Type | What it actually means |
|---|---|---|---|
| `BusinessPrice` | `amountExact` | `Decimal(20,2)` + `currency` `VarChar(3)` | **Native GHS**, exact pesewa precision, with confirmation audit and effective dating. The only honest GHS amount in the schema. |
| `BusinessOrder` | `amountUsdc` | `Decimal(20,8)`, **required**, no currency column | A USDC sale. Nothing states its currency, so nothing can contradict a GHS reading of it. |
| `BusinessOrderItem` | `unitPrice` | `Decimal(20,8)` | Inherits the order's unstated currency. |
| `BusinessInvoice` | `subtotalUsdc`, `taxTotalUsdc`, `billTotalUsdc` | `Decimal(20,8)` | USDC invoice. No currency discriminator. |
| `DineInTab` | `subtotalUsdc` | `Decimal(20,8)` | A USDC tab. |
| `BusinessLedgerEntry` | `amount` | `Decimal(20,8)` | Ledger amount in the entry's own unit, with no currency column. |
| `BusinessLedgerEntry` | `amountGhs` | `Decimal(20,8)`, optional | **A valuation**: "GHS equivalent at time of entry". Not a native GHS amount. |

Read the table with the positioning above in mind: it describes what the schema *does*,
not what the product *should* be. Four of those rows are USDC-shaped because they were
built when USDC was the rail; they are the surface that has to change.

The distinction in the last row is the one that matters most and is easiest to get
wrong. A valuation column records what a USDC amount was *worth* at a moment. A native
GHS sale records what a customer actually owes and paid in cedis. Writing a direct-cash
GHS sale into `amountGhs` would be a category error: the row would carry no proof that
cedis ever moved, and an 8-decimal valuation column is the wrong precision for pesewas.

This is why `posOrderService` refused every new POS settlement with
`POS_SETTLEMENT_NOT_ENABLED` until 2026-11-28. Its contract named the missing piece
(`enabled: false, orderCurrency: null`). With the currency contract in place for orders,
lines and the ledger, it now reads:

```js
const POS_SETTLEMENT_CONTRACT = Object.freeze({
    enabled: true,
    orderCurrency: 'GHS',
});
```

The gate is still deliberately two conditions, so `enabled: true` alone could not have
lifted the refusal. That is correct and stays. `POS_SETTLEMENT_NOT_ENABLED` is still the
answer on a deployment whose order-line columns have not been installed.

The cedi ledger row a till sale writes does **not** use `amountGhs` as a valuation. Since
the 2026-11-16 ledger contract a row tagged `currency: 'GHS'` carries native cedis in
`amountGhs` and NULL in `amount`; the valuation meaning applies only to untagged legacy
rows.

## Feature classification

Classified from the schema and the `businessOrder.create` call sites
(`createOrder` / `createGhsOrder` in `services/businessOrderService.js`, the storefront
routes, and `createOrder` in `services/businessOS/posOrderService.js`).

| Feature | Priced in | Settled how | Azaman liability? |
|---|---|---|---|
| Marketplace / storefront checkout | USDC (`BusinessProduct.priceUsdc`), or GHS from `BusinessPrice` when the request states `currency: 'GHS'` | Azaman balance → escrow | Yes, escrow-held |
| Dine-in tab, cash close | GHS on a cedi tab (`DineInTabItem.unitPriceGhs`); USDC on a legacy tab | Cash to merchant | **No** |
| Dine-in tab, in-app pay | USDC (`DineInTab.subtotalUsdc`) | Azaman balance | Yes |
| Business invoices | USDC (`billTotalUsdc`), or GHS carriers on a cedi invoice | Azaman balance | Yes |
| Till (POS) cash sale | GHS (`BusinessPrice.amountExact`) | Cash to merchant | **No** — never held by Azaman |
| Till sale by AZM or SPLIT | — | Refused permanently | — |
| Business ledger entry | entry currency: native GHS (`currency: 'GHS'`, `amountGhs`), or USDC (`amount`) | Bookkeeping | Records only |
| Susu / P2P / vault / transfers | USDC | Azaman balance | Yes |

Two conclusions follow. First, a business sale is not automatically an Azaman-held
liability: direct cash is a completed external payment that Azaman merely records.
Second, the POS pricing path reading `priceUsdc` was the specific defect that made a
truthful Ghana POS impossible; the till now prices from the confirmed GHS price and
never selects `priceUsdc`.

## The contract

Additive, preserving legacy meaning. Items 1, 2, 4 and 5 are implemented; item 3 is not.

1. `BusinessOrder.currency` — explicit discriminator (`GHS` | `USDC`), nullable for
   legacy rows so historical orders keep their USDC meaning without a guess.
2. `BusinessOrder.amountGhs` — `Decimal(20,2)`, exact pesewas, populated **only** for
   GHS orders.
3. `BusinessOrder.settlementChannel` — `DIRECT_CASH` | `AZAMAN_BALANCE` | `ESCROW` etc.,
   so a reader never has to infer who holds the money. **Not implemented.** Today
   `paymentMethod: 'CASH'` on a completed order with no escrow is what marks a sale as
   cash to the merchant.
4. `amountUsdc` becomes nullable **only** so a GHS row can leave it empty rather than
   write a fake `0` USDC. Legacy rows retain their values and their meaning.
5. A database CHECK enforces the relationship: a `GHS` order has a non-null
   `amountGhs` and a null `amountUsdc`; a `USDC` order has the inverse; a legacy null
   currency may only carry `amountUsdc`.
6. Order lines follow the same rule (added 2026-11-28): a line of a GHS order carries
   `unitPriceGhs` + `lineTotalGhs` and no USDC values; any other line carries
   `unitPrice` + `lineTotal` and no cedi values. A cedi line must also multiply out
   (`lineTotalGhs = unitPriceGhs × quantity`, unit price above zero). A line has no
   currency column of its own: its currency is its order's, and
   `readOrderLineAmount` (`src/lib/businessOrderCurrency.js`) refuses a line whose
   filled columns disagree with its order.

### Operational caveat that must not be glossed over

Production schema management is `prisma db push`, which does **not** create CHECK
constraints. So the constraint has to arrive through a reviewed, idempotent SQL
bootstrap step, and the service layer must enforce the same invariant regardless.
Declaring a database invariant that production never applies would be worse than
having none, because it buys false confidence. This is recorded as an owner-visible
deployment step, not silently assumed.

## Required reader changes

Every aggregate and report that sums `amountUsdc` must filter by currency, or GHS
revenue will be silently summed into USDC totals (or dropped). 79 non-test files
reference `amountUsdc`; the report and revenue paths are the ones that change
behaviour, and they need per-currency grouping rather than a total.

Done, and reading till sales correctly: `getBusinessStats` and its daily series
(`services/businessOrderService.js`, through `sumOrdersByCurrency`) report GHS and USDC
side by side and never merge them; the business ledger reports
(`services/businessOS/businessLedgerService.js`) keep native GHS in their own
`nativeGhs` totals and leave cedi rows out of every USDC figure.

Still USDC-only, so a cedi sale is absent from them rather than mislabelled:
`GET /api/business/marketplace/stats` and `GET /api/business-os/booking/dashboard`
(`_sum: { amountUsdc }`), the storefront order value in `services/storefrontService.js`,
order amounts in `services/bizNotificationService.js`, and the average order value of
`GET /api/business-os/analytics/customer`, which also counts cedi orders in its
divisor. None of them adds cedis to a USDC figure; each needs the per-currency
treatment above before it can speak for a merchant who takes cedis.

## Explicitly out of scope

- Using `priceUsdc` for a GHS sale.
- Treating AZM as cash, or routing customer cash through a cashier's `azmBalance`.
- In-app GHS payment from a customer native-GHS balance: that needs a corresponding
  business-liability account, ledger, receipt, transfer and reconciliation path, and
  remains disabled until it exists and is verified.
- Any GRA-certified tax invoice claim.
