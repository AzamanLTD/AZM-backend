# Shop receipts for external cedi payments

An accepted order is a request for direct payment. Azaman neither initiates the transfer nor holds the money. A confirmed receipt is the merchant's statement about funds received outside Azaman. It never creates a wallet credit, escrow or provider callback.

## How to verify the flow

1. In Business Portal, open **Verification → Shop payments and receipts**. The business owner enters the authorised mobile money or bank details. An employee's review grant cannot change them.
2. In Admin Portal, open **Business verification → Review accounts**. Compare the receiving number and holder with the merchant's authorisation. Approve that revision only. A different revision requires a fresh decision. Admin approval uses the existing business verification permission.
3. In the business payment panel, select an active outlet and enter the final amount for the direct order. Acceptance currently belongs to the owner. The entered amount must equal the order's exact GHS total. Products linked to another outlet prevent acceptance.
4. The customer opens **Payment details** on the order. Until both checks pass the server withholds the account. After paying externally, the customer supplies a receipt image, amount, sender name, time and transaction reference.
5. The owner can grant receipt review to an active employee for a single outlet. Test another outlet and revoke the grant while the receipt is open. The next read or write must be refused. Existing general staff rights do not grant receipt review.
6. The reviewer checks the external account. Confirmation requires an explicit attestation and matching amounts. Disputes require a reason. Underpayments and overpayments require the actual amount and other issues require an explanation. The activity history records the actor, employment when delegated, outlet, order, decision and time.
7. A direct GHS handover needs a confirmed receipt and the pickup code. The review itself leaves fulfilment unchanged.

## Release constraints

This change depends on the external payment service, field encryption, receipt processing and the Shop receipt migration. The owner controls the database rollout. No historical order has been automatically accepted or confirmed. Review existing direct orders before activation because the handover rule also applies to them.

If an account that was already shown changes, open instructions are paused. Do not direct the buyer to pay again. Resolution of a payment made against superseded instructions, reissuing instructions and reopening a dispute require separate handling. Current receipts contain private evidence and are available only through authenticated participant reads. Verification of a screenshot by a payment provider is outside this workflow.
