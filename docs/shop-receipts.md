# Shop receipts for external cedi payments

An accepted order is a request for direct payment. Azaman neither initiates the transfer nor holds the money. A confirmed receipt is the merchant's statement about funds received outside Azaman. It never creates a wallet credit, escrow or provider callback.

## How to verify the flow

1. In Business Portal, open **Verification → Shop payments and receipts**. The business owner enters the authorised mobile money or bank details. An employee's review grant cannot change them.
2. In Admin Portal, open **Business verification → Review accounts**. Compare the receiving number and holder with the merchant's authorisation. Approve that revision only. A different revision requires a fresh decision. Admin approval uses the existing business verification permission.
3. In the business payment panel, select an active outlet and enter the final amount for the direct order. Acceptance currently belongs to the owner. For a direct acceptance the entered amount must equal the order's exact GHS total. Alternatively, send a discounted quote for this order. Products linked to another outlet prevent acceptance.
4. The customer opens **Quote and payment details** on the order. Until both checks pass the server withholds the account. After paying externally, the customer supplies a receipt image, amount, sender name, time and transaction reference.
5. The owner can grant receipt review to an active employee for a single outlet. Test another outlet and revoke the grant while the receipt is open. The next read or write must be refused. Existing general staff rights do not grant receipt review.
6. The reviewer checks the external account. Confirmation requires an explicit attestation and matching amounts. Disputes require a reason. Underpayments and overpayments require the actual amount and other issues require an explanation. The activity history records the actor, employment when delegated, outlet, order, decision and time.
7. A direct GHS handover needs a confirmed receipt and the pickup code. The review itself leaves fulfilment unchanged.

## Discounted Shop orders

The owner may offer a lower total on an open direct GHS order before accepting it for payment. The outlet must be active and compatible with all products. Sending confirms availability and creates an offer for 24 hours. The original total and reduced price are exact decimal strings. Each revision has a new number. A revision replaces the previous offer, so refresh the order if either party has made a change. Neither receipt reviewers nor the buyer can set the price.

The buyer compares the two totals and saving on the order. The buyer sends only the decision and the exact version shown. The server locks the order and checks the latest version and expiry before recording that decision. Declining leaves the original total in place. Accepting applies the order-level discount to BusinessOrder.amountGhs and creates the receipt request in the same transaction. Catalogue and item prices stay unchanged. The customer must still wait for an approved account, pay externally and provide proof. Acceptance does not change the order to paid.

The 24-hour lifetime is a working default. Per-line negotiation, changes to quantity or fulfilment, counteroffers and automatic chat notices are outside this flow. Before releasing, verify how the order-level discount appears in tax reporting, rewards and printed receipts.

## Release constraints

This change depends on the external payment service, field encryption, receipt processing the Shop receipt migration and the subsequent 20261221120000_shop_order_quotes migration. The owner controls the database rollout. No historical order has been automatically accepted or confirmed. Review existing direct orders before activation because the handover rule also applies to them.

If an account that was already shown changes, open instructions are paused. Do not direct the buyer to pay again. Resolution of a payment made against superseded instructions, reissuing instructions and reopening a dispute require separate handling. Current receipts contain private evidence and are available only through authenticated participant reads. Verification of a screenshot by a payment provider is outside this workflow.
