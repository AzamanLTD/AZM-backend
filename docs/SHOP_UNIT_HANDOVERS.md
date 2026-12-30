# Shop unit handovers

A serial number answers two questions. Which purchase order brought this unit into the shop? Did a clerk record it in a particular transfer? Neither answer proves that the unit is still on the shelf. A product barcode identifies a kind of item. It cannot identify which physical unit arrived.

## Release order

1. Complete the service upgrade on every worker before enabling serial entry. Keep the new service in place once staff have recorded any numbered transfers. Older services do not enforce the receipt and return requirements.
2. Have the owner apply the two additive changes in order, first 20270106150000_shop_unit_receipts and then 20270106160000_shop_transfer_units. The release includes no backfill. An existing sale, count or transfer cannot establish a serial number.
3. Check the purchase ledger with a stock manager. Only a tracked line bound to an active outlet should offer entry. Check the transfer board for two managed branches. The app and portal rely on the separate capabilities advertised by the service.
4. Rehearse with the matching clients on a disposable shop before accepting staff handovers. See the serials case in [the shop rehearsal](../test-support/shop-loopback.md).

If a migration is pending, ordinary unnumbered receipts and branch transfers are still usable. An unavailable register must produce an error for a numbered write. If a branch cannot complete a numbered transfer, preserve the transfer and the outstanding units. Do not roll back the schema, clear history or enter a second adjustment to force the totals to match.

## Receiving a delivery

Count physical units after unpacking any supplier packs. Record one printed label per line of text, up to 100 units for one order line. Leading zeroes and internal spaces matter. Case alone does not make a new serial. All labels for the delivery commit with the stock change or none do. If confirmation is lost, use stock history and the original receipt lookup before recording an expense or trying to receive the same goods again.

A shop-wide stock reader may search within the current business. Search is a private request body. The original product, outlet, purchase reference and time are historical facts. Neither lookup nor the branch transfer board is a customer ownership search. Keep raw numbers out of support logs.

## Moving units between branches

Verify the source and destination shelves and the complete set of physical labels before dispatch. Only unsized goods support numbered transfers. Individual labels on a mixed-size receipt do not identify their sizes. When a numbered delivery arrives, scan or enter only the units actually received. Return only outstanding units physically back at the original branch. Partial receipts and returns can occur separately.

If two staff members act on the same count, refresh after a conflict and compare the remaining units before starting another action. A retry with the same reference must represent the same action and serial set. Reordering labels or changing capitalization does not turn a retry into a new dispatch.

## Limits

This register preserves receipt and transfer evidence. It does not allocate serials to online reservations, counter sales, customer returns or damaged goods. Staff must still reconcile physical stock. A refund does not prove that the item came back, and a previously reserved unit must not be deducted again at collection.

## Selling at a specific outlet

An outlet cashier can use the till without gaining general order or refund powers. The staff profile's canUseTill field is a navigation hint. Request branches with the settlement settings and use only a returned active branch. If branchRequired is true, an empty list means the staff member cannot sell anywhere. A single result still needs an explicit choice. Older clients without that choice may receive a refusal. Never retry an outlet refusal as an unrestricted sale.

Keep the operator, business, location and sale key together through product lookup, the customer's phone connection and the receipt. A change of outlet ends the old basket. An offline sale keeps its original location when the device reconnects. A retry with the original key must not sell twice. Use an authorized account to check the original order before attempting another sale after a shift change.

A reversal uses the outlet recorded on the order. If the item has since moved to a different location, count it there before adjusting stock. The checkout still records quantities. A matching count does not establish which physical serial was sold or returned.

## Completing a Shop delivery

For new deliveries with a configured delivery plan, choose a courier and mark the order out for delivery before handing it over. This also applies if the courier charges no separate fee. After recall, dispatch again. A quoted fee must be approved on its own terms. An accepted discount already included in the price must not be subtracted again. Older orders without a routing commitment keep the previous handover rules.

Rehearse with two outlets and two workers. Revoke a worker's branch during review, switch the linked phone to a different branch and retry a saved sale. Each mismatch must leave stock and the customer's receipt unchanged. Then try the original authorized sale and a reversal at its recorded location. For a delivery, repeat after recall and after replacing the courier. Check that a stale fee decision cannot authorize the new terms.
