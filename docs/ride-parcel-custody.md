# Ride parcel custody at the desk

The operator takes custody when the server issues a waybill. A pending waybill can describe a parcel waiting at its first desk or one received at a connecting station. In both cases the operator must retain the history.

## Retired removal operation

`DELETE /api/business-os/transit/cargo/:id` still requires an authenticated cargo manager. It returns HTTP 410 with `success: false` and `code: PARCEL_DELETE_RETIRED` for any ID, without looking up or deleting the record. The response does not reveal whether a parcel belongs to another operator. A desk that physically returns a parcel should use the existing status action with `RETURNED`, a reason and the reviewed trip and timestamp. Never convert a failed removal into an automatic return.

## Confirming a desk decision

- Open the parcel again before editing its cedi price. Send both `expectedTripId` and the original ISO `expectedUpdatedAt` with `priceGhs`. A partial review returns HTTP 400. A changed trip or version returns HTTP 409. Older clients may omit both fields. Refresh the details after a conflict and get a fresh decision.
- Once delivered or returned, a waybill can receive its first missing cedi amount. An existing price, including zero, cannot be replaced. A conflicting change returns HTTP 409 with `PARCEL_PRICE_CLOSED`. Saving the current amount on the current version leaves the timestamp and history untouched. A new or changed amount writes a cargo-manager history event in the same transaction. The event records the operator, trip, time and exact amounts. Customers and cargo viewers do not receive price history or a notification about a price edit.
- When a staff member loses cargo access while a write waits, the server rejects the change. Reopen the authorized workplace. Never replay the earlier action under a different operator.
- Intake and code renewal can return a collection code. Staff cargo responses use `private, no-store`. Keep codes out of logs, notifications and persistent caches. If a walk-in submission loses its response, reconcile against the manifest before another attempt. Walk-in submissions have no retry key.
- The sender may withdraw an open request before intake. A repeated withdrawal returns the saved decision without another notification. Once accepted, the request remains linked to its waybill, even after a recorded return.
