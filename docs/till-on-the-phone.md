# The till on the customer's phone

What a cashier rings up appears on the customer's own phone, item by item, and the
receipt stays there. No paper is needed. Code: `services/till/`,
`routes/tillLiveRoutes.js`.

## Receiving a receipt at a beacon till

The beacon broadcasts an identifier. The online customer app resolves the observation
through Presence and offers a separate choice to receive a basket at that outlet.
Opening a store alone does not opt anybody in. Discovery consent is required. Venue
sharing is independent. A GPS fix, a staff session or an open table alone cannot qualify.

1. Read `GET /api/me/till-baskets/nearby?sessionId=...` and set the choice with
   `POST /api/me/till-baskets/nearby` using a session ID and a boolean `enabled`.
   Only the shopper gets their four digits. A repeated tap does not prolong the
   five-minute window, which also ends with the visit.
2. Submit the four digits as a string and an explicit `locationId` to
   `POST /api/business-os/pos/live`. The server checks cashier access, rollout
   gates and active offers at this branch. It rejects ambiguous or unavailable
   matches with the same fallback. No cashier can request a list of visitors.
3. A single match creates an anonymous request for up to three minutes. Only the
   intended account can say yes. Accepting consumes the offer and starts the
   ordinary live basket. The cashier may already have entered items. The shopper
   receives the current basket on approval and subsequent changes as they happen.
   The shopper can withdraw an offer, reject a request or leave a live basket.
4. A sale while still waiting closes the request without attributing the receipt.
   A branch mismatch rejects checkout. A confirmed sale records the ordinary
   phone-approved receipt. The visit and four digits grant no payment authority.

The migration `20270106140000_till_nearby` adds a short-lived grant table with
references to Presence and the pending basket. No suffix is persisted in that
table. Expired offers are ignored immediately and pruned in bounded batches.
Apply the migration before enabling the feature. The build and server Presence
switches and existing till rollout remain necessary. Check two phones with the
same suffix, a branch change, permission denial and an interrupted connection on
real equipment before rollout. The six-digit code and QR remain independent.

## The rules

- **Nobody is put on a basket without their yes.** Showing the shopping code is the
  yes. An Azaman number is public, so it only asks the person's phone.
- **The till sends items, never prices.** The server prices the basket with the same
  code as the sale, and both screens show that answer.
- **A basket is not a sale.** It moves no money and no stock. Whatever goes wrong with
  it, `POST /pos/order` sells as to anybody.
- **The sale has no customer** (`BusinessOrder.customerId` is NULL). The person is on
  the receipt (`TillReceipt`), which gives no review and no reward.
- **The shop sees a first name and a picture**, never a number, an email or a phone, and
  only from the yes until the customer is off the basket. Somebody who scanned a
  receipt is not named to the shop at all.

- **While the till is closed** (`GlobalSettings.posCashTillEnabled` off) only Azaman's own
  testing businesses can sell. `shop.isTesting` is then on the basket and the receipt, and
  both must be shown with the "Testing" tag. `codes` is true for their people and for
  Azaman's own team, and for everybody once the till is open. An Azaman number still
  asks anybody's phone, so a test needs no account of a special kind.

## The till (`orders.manage`)

One field takes all of: the scanned QR (`azaman://shop/<token>`), the six digits, or an
Azaman number (`AZM-#########`, also as `azaman://id/...`).

| Request | Answer |
|---|---|
| `POST /api/business-os/pos/live { code, locationId? }` | `{ basket }` |
| `GET /api/business-os/pos/live/:basketId` | `{ basket }` |
| `PUT /api/business-os/pos/live/:basketId { items, change }` | `{ basket, stale }` |
| `POST /api/business-os/pos/live/:basketId/let-go` | `{ basket }` |
| `POST /api/business-os/pos/order { ..., liveBasketId }` | as before, with `receipt: { url, kept }` |
| `GET /api/business-os/pos/orders/:orderId/receipt` | `{ receipt: { url, kept } }` |

`GET /api/business/orders` gives such a sale `tillCustomer: { name, pictureUrl }`.

`basket`: `{ id, status, closedBy, revision, connectedBy, locationId, customer: { name, pictureUrl } | null, lines, takenOff, subtotalGhs, taxLines, taxGhs, totalGhs, orderId, expiresAt }`.
`status` is `ASKING`, `LIVE`, `DONE` or `CLOSED`; `closedBy` is `CUSTOMER`, `SHOP` or `TIME`.

`items` is the whole basket as it is on the till now. `change` is the till's own count,
higher each time; after a restart read the basket and go on from `revision + 1`. Send the
latest state only: wait for the answer before sending the next, and skip what was
overtaken. A `409 BASKET_CLOSED` means the customer is off it: go on without them.

Refusals: `CODE_NOT_READ` 400, `CODE_NOT_FOUND` 404, `CODE_USED` 409, `OWN_ACCOUNT` 403,
`TOO_MANY_CODES` and `TOO_MANY_ASKS` 429, and those of the sale itself for an item that
cannot be sold (`GHS_PRICE_UNAVAILABLE`, `INVALID_PRODUCT_OPTIONS`). An unknown Azaman
number is answered exactly like a known one: `ASKING`.

## The customer

| Request | Answer |
|---|---|
| `POST /api/me/shopping-code` | `{ code, qr, expiresAt }`: five minutes, one basket; ends the one before |
| `GET /api/me/till-baskets` | `{ baskets, codes }`: open now, and whether to offer the shopping code |
| `GET /api/me/till-baskets/:id` | `{ basket }` |
| `POST /api/me/till-baskets/:id/yes`, `/not-mine` | `{ basket }`; `409 BASKET_CLOSED`, `409 BASKET_DONE` |
| `GET /api/me/till-receipts?q=&before=` | `{ receipts, next }`, twenty at a time |
| `GET /api/me/till-receipts/:orderId` | `{ receipt }` |
| `POST /api/me/till-receipts/keep { link }` | `{ receipt }`; `409 RECEIPT_KEPT` when somebody else keeps it |
| `DELETE /api/me/till-receipts/:orderId` | off this account; the link still shows it |

The customer's `basket` has `shop: { id, name, logoUrl, category }`, `branch` and
`updatedAt` in place of `customer`. While `ASKING` it holds no lines and no total.

`receipt`: `{ orderId, number, status, at, shop, branch: { label, address, phone } | null, currency, lines: [{ name, note, quantity, unitPrice, lineTotal }], subtotal, taxLines: [{ name, amount }], tax, total, paidWith, cashGiven, change, takenBack: { at, amount } | null, url }`.
`status` is `PAID` or `TAKEN_BACK`. An amount an older sale did not record is `null`.

## Anybody with the link

`GET /api/public/receipts/:token` gives the same receipt with `kept`. The link is
`https://azaman.tech/r/<token>`. It never names the person who keeps it.

## Live

| Event | Room | Payload |
|---|---|---|
| `till_basket_changed` | the customer's `user_<id>` | `{ basket }` as above. Drop one whose `revision` is lower than the one shown |
| `till_customer_changed` | the cashier's `user_<id>` | `{ basket }`: they said yes, or "Not mine" |
| `till_receipt_changed` | `user_<id>` of whoever keeps it | `{ orderId, status }`: the sale was taken back |

Events are best effort. After a reconnect, read the basket again.

Notices: `/till-basket` with `basketId` (a shop asks), `/till-receipt` with `orderId`
(paid, or taken back). Neither says an amount: a locked phone shows it.

## Limits

Ten wrong codes in ten minutes for a cashier and forty for a business. Twenty Azaman
numbers in ten minutes for a cashier; one person is asked at most three times in ten
minutes by the same business, and the till is not told when it was more. A basket closes
thirty minutes after its last change, a question after three.
