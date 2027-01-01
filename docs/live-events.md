# Live events (Socket.IO)

The server is Socket.IO on the API host. A client connects with its JWT in the
handshake (`auth.token`) and is put in `user_<id>` and `balance_room_<id>` at
once. Rooms do not survive a reconnect: join again on every `connect`.

Code: `src/sockets/liveChannels.js` (rooms, joins, emit helpers),
`services/businessOS/kitchenRoutingService.js` (kitchen events).

## Joining (client to server)

Every join takes an acknowledgement callback and answers
`{ ok: true, rooms: [string] }` or `{ ok: false, code }` (`FORBIDDEN`,
`NOT_FOUND`, `UNAVAILABLE`). An id that does not exist and one the caller may
not see are both `NOT_FOUND`. The business is always the caller's own (the
owner's business, or the active employment); a client never names it, except
in `join_business_orders`.

| Event | Payload | Who may join | Room |
|---|---|---|---|
| `join_business_kitchen` | `{ locationId? }` | owner, or staff with `restaurant.kitchen.view`, `restaurant.dinein.manage` or `restaurant.floor.serve` | `biz_<bp>_kitchen`, or `biz_<bp>_loc_<loc>_kitchen` with a location of that business |
| `join_dinein_tab` | `{ tabId }` | the tab's customer, or staff of its business with `restaurant.dinein.manage`, `restaurant.kitchen.view` or `restaurant.floor.serve` | `dinein_tab_<tabId>` |
| `join_dinein_table` | `{ tableId }` | staff of the table's business with `restaurant.dinein.manage`, `restaurant.tables.manage` or `restaurant.floor.serve` | `dinein_table_<tableId>` |
| `join_transit_trip` | `{ tripId }` | a passenger with a booking on the trip, or staff with `transit.trips.view` or `transit.trips.manage` | `transit_trip_<tripId>` |
| `join_business_orders` | `{ businessProfileId? }` | owner, or ACTIVE staff with `orders.view` or `orders.manage`, of the named business; with none named, of their default business | `biz_<bp>_orders` |

`leave_business_kitchen { locationId? }` (no location leaves every kitchen
room), `leave_dinein_tab { tabId }`, `leave_dinein_table { tableId }`,
`leave_transit_trip { tripId }` need no check.

The orders room: a `businessProfileId` that is malformed, unknown or not the
caller's own is `FORBIDDEN`, never answered with the default business. A socket
follows one store at a time: naming a store leaves any other store's orders
room at once, also when the named one is refused. A join overtaken by a leave
or by another store before it was authorised answers `SUPERSEDED` and joins
nothing. `leave_business_orders { businessProfileId? }` leaves the orders room,
unless it names a store other than the one since selected.

## Events (server to client)

`Order` is a kitchen ticket in the shape `GET /api/business-os/restaurant/kds`
returns in `board.allOrders`: the KitchenOrder row with `items`,
`dineInTab { id, status, guestLabel, customer { id, username }, table { id, label } }`
and `businessOrder { id, orderRef, status, customer { id, username } }`.

| Event | Payload | Rooms | When |
|---|---|---|---|
| `kds_new_order` | `{ businessProfileId, locationId, order }` | kitchen (business and the ticket's branch) | a ticket appears, in any state (PENDING, HELD, NEW) |
| `kds_order_updated` | `{ businessProfileId, locationId, order }` | kitchen | any change: confirmed, released, bumped, an item moved, declined, a line out |
| `kds_pass_ready` | `{ businessProfileId, locationId, order }` | kitchen | a ticket reached READY: the pass, and the waiter's "ready" buzz |
| `kds_hold_changed` | `{ businessProfileId, locationId, holdActive, businessWide, holdSetById, holdSetByName, holdSetAt, queuedCount }` | kitchen (a business-wide change reaches every branch room) | the hold was switched on or off |
| `kitchen_settings_changed` | `{ businessProfileId, kitchenRouting }` | every kitchen room of the business | routing changed |
| `menu_item_availability` | `{ businessProfileId, productId, isAvailable }` | kitchen | a dish was sold out ("out" from the kitchen, or the 86 toggle) or back |
| `tab_kitchen_updated` | `{ tabId, lines: [{ tabItemId, name, quantity, kitchenState }] }` | `dinein_tab_<id>`, `dinein_table_<tableId>`, the tab customer's `user_<id>` | any ticket of the tab changed; always the whole tab |
| `dine_in_item_added` | `{ tabId, item }` | the customer's `user_<id>` (as before), and now the tab and table rooms | a line was added |
| `waiter_pass_ready` | `{ businessProfileId, tabId, tableLabel, guestLabel, orderId, ticketNumber, status, lines: [{ itemId, tabItemId, name, quantity, status }], text }` | the table's waiter's `user_<id>` (`DineInTab.waiterUserId`) | a ticket of their table reached READY ("Table 4: Jollof x2 ready"); also a push notification. Once per ticket |
| `waiter_estimate_changed` | `{ businessProfileId }` | the assigned on-duty waiter at this outlet | After a chef changes a live ticket estimate, refresh the authorized floor read. This carries no table or guest detail and does not trigger a push. |
| `waiter_confirm_needed` | same as `waiter_pass_ready` | the table's waiter's `user_<id>` | a new PENDING ticket waits for their confirmation (routing CONFIRM); also a push notification |
| `waiter_bill_asked` | `tabId`, `tableLabel`, `text` | the table's waiter's `user_<id>`; everybody on duty who may wait on it when nobody looks after it | the table asked for its bill; also a push notification |
| `floor_tab_updated` | `{ businessProfileId, locationId, tabId, waiter: { id, username } \| null }` | kitchen | a table was taken, given back or given to another waiter |
| `table_booking_updated` | `{ businessProfileId, bookingId?, waitlistEntryId?, status?, startsAt?, what }` | kitchen | a table booking was made, cancelled, seated or missed, or a guest joined the waitlist from the app |
| `trip_updated` | `{ tripId, status, departureAt, arrivalAt }` | `transit_trip_<id>` | the operator changed the trip |
| `device_paired` | `{ pairing }` | the `user_<id>` of the portal user who showed the code | a staff phone claimed the pairing code |
| `device_ended` | `{ pairing }` | that portal user's `user_<id>`, and the phone user's `user_<id>` | the portal or the phone ended the pairing |
| `work_access_changed` | `{ businessProfileId }` | the `user_<id>` of that member of staff | they were paused, resumed, removed, brought back, or their role or rights changed; read `GET /employees/me` and `/employees/my-workplaces` again. Their phones have already left the rooms they may no longer be in |
| `device_scan` | `{ pairingId, businessProfileId, label, kind: 'BARCODE'\|'QR', value, staffUserId, staffName, at }` | that portal user's `user_<id>` | the paired phone scanned something; the scan itself is not stored |
| `shop_order_new` (also `storefront:order:new`) | `{ orderId, orderRef, itemCount, fulfilment, currency, amount }` (cedi amount only; null for a USDC-kept order) | `biz_<bp>_orders` | a customer placed a store order: the staff buzz, sent once any promotion is applied (the amount is what the customer pays) |
| `till_basket_changed`, `till_customer_changed`, `till_receipt_changed` | see `docs/till-on-the-phone.md` | the customer's, the cashier's or the keeper's `user_<id>` | a till rang something up for a customer who shows their code |
| `shop_order_updated` | `{ orderId, orderRef, fulfilment, stage, stageAt, status, pickupLocked }` | `biz_<bp>_orders` and the customer's `user_<id>` | staff moved the order a step, handed it over, or five wrong pickup codes locked its handover |
| `outside_payment_updated` | `{ kind, billId, businessId, state, version }` | the payer's and each reviewer's `user_<id>`, `biz_<bp>_orders` | a payment made outside Azaman moved: proof sent, a reminder, confirmed, or a problem. Read `GET /api/external-payments/bills/:kind/:id` again |

For a phone scan sent with `requireReceipt: true`, the matching portal page should
acknowledge `{ received: true, pairingId }` only after handling the event for its
active business. The API accepts one matching receipt within two seconds, even
if another tab is silent. A response with `receivedByPortal: true` only confirms
receipt by the page. Check the till separately for the actual cart change.
On `409 SCAN_UNCONFIRMED` check the portal before retrying. The scan may have
arrived even if the acknowledgement was lost. Older callers still receive a
best-effort relay response without the receipt field.

Earlier events (`order_*`, `balance_update`, trade, chat, `biz_notification`,
`transit_booking_update`, ...) are unchanged.

## Kitchen board refresh

Send `join_kitchen_board` with an explicit `businessProfileId` and wait for an acknowledgement containing `ok: true` and that identifier. Joining another job replaces the previous selection even on refusal. Send `leave_kitchen_board` with the matching identifier on exit. Rejoin after reconnecting.

For new and changed tickets the server emits `kitchen_board_changed` with only the business identifier. Coalesce bursts and read the authorised HTTP board again. A signal carries no ticket content or authority. Keep polling as a fallback. A client with restricted outlets cannot subscribe to the whole board when outlet scoping is enabled. This subscription does not alter the legacy kitchen rooms.

## Ticket and line states

Ticket (`KitchenOrder.status`, also on each item):
`PENDING` (waiting for a waiter) -> `NEW` or `HELD` (kitchen on hold) ->
`NEW` -> `PREPARING` -> `READY` (on the pass) -> `SERVED`; `PENDING` or `HELD`
can be declined to `CANCELLED`; a single line the kitchen is out of is
`CANCELLED` on its own.

Line (`kitchenState` on `GET /api/dine-in/tabs/:tabId` items and in
`tab_kitchen_updated`): `NOT_SENT`, `AWAITING_CONFIRMATION`, `HELD`, `SENT`,
`PREPARING`, `READY`, `SERVED`, `UNAVAILABLE`. A line split over several
tickets shows its least advanced part.

## Delivery

Best effort, after the database write commits; a client that missed events
(offline, reconnecting) reads the board or the tab again. Polling is the
fallback, not the rule.

### Menu refresh

Emit `join_business_menu` with `{ businessProfileId }` to follow exactly one workplace. The server checks the selected business and restaurant.menu.view. A switch replaces the previous selection even if refused. A successful acknowledgement includes `ok: true` and the selected businessProfileId. Leave with `leave_business_menu` and that same id. Join again on reconnect.

The `business_menu_changed` signal contains only businessProfileId. It tells visible clients to reread the authorised menu state. It never grants a ticket subscription. Keep a periodic refresh for missed events.

### Live menu selection test

For the same disposable lab with MENU_LAB set, include socket.io-client on NODE_PATH alongside the lab socket adapter. Run `node test-support/menu-loopback.cjs live-check`. The fixture starts and closes its own loopback HTTP and Socket.IO server. Two sessions of a manager with two jobs swap workplaces between sell-out and restoration. A different owner receives neither signal. Test identities replace socket sign-in.
