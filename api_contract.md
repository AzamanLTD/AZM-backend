# Azaman V2 — API Contract

> **This document is the canonical contract.** It supersedes every prior
> version. If any code in this repo disagrees with what is written here, the
> code is wrong. Open a PR.
>
> See `AZAMAN_MASTER_SOUL.md` for the architectural rules that this contract
> implements.

## Conventions

- **Base URL**: `http://localhost:3000/api`
- **Auth**: `Authorization: Bearer <jwt>` on protected routes.
- **Content-Type**: `application/json` (multipart where noted).
- **Envelope**:
  - Success: `{ "success": true, "message": "...", "data": { ... } }`
  - Error:   `{ "success": false, "code": "...", "message": "..." }`
- **Currencies**: Internal balances are USDC. GHS values displayed to users
  are computed from the canonical `USDC/GHS` retail oracle snapshot, using
  `availableBalance × GlobalSettings.liveRetailRate` ("the Hologram"). The
  backend never persists GHS as a balance. Legacy `liveUsdToGhs` values are
  compatibility metadata and are not the canonical user-facing rate.
- **Idempotency**: All financial mutations are wrapped in
  `prisma.$transaction`. Webhook endpoints are idempotent by `txHash` /
  `reference`.

## Phase A reconciliation — what changed

| Change | Status | Replacement |
| --- | --- | --- |
| `POST /trades/release` | **REMOVED** | `POST /p2p/complete` |
| `POST /deposit/transfer` | **REMOVED** | `POST /chat/transfer` |
| Socket event `vendor_release_crypto` | **REMOVED** | `POST /p2p/complete` |
| `POST /deposit/fiat` (auto-credit) | **REMOVED** | `POST /deposit/fiat/initiate` + `POST /deposit/fiat/webhook` |
| `User.lockedBalance` mutated on initiate / release | **REMOVED** | `User.escrowLockedBalance` (V2 ledger split) |
| `User.lockedBalance` column itself | **DROPPED** (Phase J, 2026-05-25) | Field deleted from schema. Active V2 escrow lives in `escrowLockedBalance`. |
| `User.ghsBalance` column | **DROPPED** (Phase J, 2026-05-25) | Hologram model derives GHS = `availableBalance × yellowCardRate` on read. No persistent fiat bucket. |
| Inline `setInterval` auto-cancel in `server.js` | **REMOVED** | `workers/tradeWorker.js` (canonical owner) |
| `warRoomController.systemLedger` references | **REMOVED** | `SystemMasterCrypto`, `SystemHotWallet`, `SystemFiatPool`, `SystemProfitFees` (V2 singletons) |
| `markAsPaid` writing legacy `Message.text` / `imagePath` fields | **REMOVED** | V2 `Conversation` + `Message.{conversationId, messageType: IMAGE_PROOF, content}` |

Banned-user enforcement: every protected write route is now wrapped in the
**ban guard** (`middleware/banGuardMiddleware.js`). Banned users retain
read-only access (`GET` requests pass through). Any non-`GET` request from a
non-`ACTIVE` user returns `403 ACCOUNT_RESTRICTED` with `banStatus`,
`banUntil`, and `appealEmail` in the body.

---

## Coverage gaps — closed in Phase L (2026-05-25)

This contract was bootstrapped during Phase A and intentionally narrow.
Phase B flagged 9 route trees as "implementation precedes spec" — they
existed in `routes/` and were reachable, but were not yet documented here.
**Phase L closes that gap.** The full set is now documented below:
`/api/friends/*`, `/api/savings/*`, `/api/security/*`, `/api/users/*`,
`/api/auth/sso`, `/api/ai/*`, `/api/kyc/*`, `/api/vendor/*`,
`/api/oracle/*`.

**Going-forward convention.** When you change a route signature in any
PR, write the change into this file in the **same** PR. The contract
is the source of truth — code that disagrees with it is by definition
wrong.

Phase B audit (2026-05) verified the live behaviour matched the contract
for every section that was already written; Phase L was a pure documentation
catch-up against live code (no behaviour change). The original "Coverage
gaps" table is preserved in PR #34's history.

---

## Authentication — `/auth`

### `POST /auth/register`
Body: `{ username, email, password }`. Returns `201` with the new user's
public profile. A username that could be mistaken for Azaman is refused as in
"Names" below; a reserved one with `400 NAME_RESERVED`.

### `GET /handles/check?handle=` and `POST /handles/hold` (public)
A username refused for the reasons in "Names" below is `INVALID` with the
`reason` `RESERVED`, as a reserved one always was. The check adds `code` and
`message` (the words to show). The hold keeps its code `HANDLE_INVALID` and has
the same words in `message`.

### `POST /auth/login`
Body: `{ email, password, totpToken? }`. Returns `{ token, user }`.

**Accounts with the authenticator switched on** also need `totpToken`. The
answers are those of Google and Apple sign-in, so a client handles both the
same way: ask for the code and send the same request again with it.

- `403 SSO_TOTP_REQUIRED`: the password is right and a code is needed.
- `403 SSO_TOTP_DENIED`: the code is wrong or was already used. Five wrong
  passwords or codes in a row lock the account for 15 minutes (`423`).
- `503 TOTP_CLAIM_STORE_UNAVAILABLE`: the code could not be checked just now.

`totpToken` may also be one of the account's **backup codes** (`K7M2Q-9XR4T`;
letter case, spaces and the dash do not matter). Each works once. The answer
then also carries `backupCodesLeft`. `POST /auth/sso` and
`POST /auth/business-session/sso` take them the same way, count wrong codes
towards the same lockout and answer `423 SSO_LOCKED` when the account is locked.

A wrong password answers `401` whether or not a code was sent.
`POST /auth/business-session/login` and `POST /auth/admin-session/login` take
the same body and give the same refusals.

`POST /auth/admin-session/login` and `POST /auth/admin-session` (restore) also
let in someone with the support right who is not an admin. Their `user` is
`{ id, username, displayName, role, access: "support" }`, without balances, and
their access token works on `/support-desk` only: every other route that needs a
sign-in answers `403 OUT_OF_SCOPE`.

`POST /auth/admin-session/sso` (`{ idToken, provider, password?, totpToken? }`)
is `/auth/sso` for the admin portal. It opens accounts that already are admins:
anyone else, with or without an account, gets `403 ADMIN_REQUIRED`, and nothing
is made or linked. The refresh token stays in the admin cookie.

### `GET /auth/settings/rates` (public)
Returns the live oracle snapshot, including the canonical `USDC/GHS`
retail rate (`liveRetailRate`), settlement/display currency metadata, source,
and freshness information. `liveUsdToGhs` is legacy compatibility metadata.

### `GET /auth/me/:id` (auth)
Returns the authenticated user's full balance shape: `availableBalance`,
`vendorUnallocatedBalance`, `escrowLockedBalance`, `disputeEscrowBalance`,
`azmBalance`, plus profile fields.

> **Phase J (2026-05-25):** `lockedBalance` and `ghsBalance` were dropped
> from the User schema. They are no longer present on this response.
> Pre-Phase-J clients that read those keys will get `undefined` and should
> either upgrade or fall back to `availableBalance` for spendable USDC and
> the live yellow-card rate × `availableBalance` for the GHS hologram.

### `PUT /auth/fcm-token` (auth)
Body: `{ fcmToken }`. Persists the FCM token used by `pushIfOffline`.

### `POST /auth/sso` (public) — Federated sign-in (Google / Apple)
Body: `{ idToken, provider, referredByCode? }` where
`provider ∈ {'google', 'apple'}` and `idToken` is a Firebase ID token
obtained client-side via the Firebase Auth SDK.

**Flow.** Backend verifies the Firebase ID token (via
`firebase-admin.auth().verifyIdToken`), extracts `email`, `name`,
`picture`. If the user exists (matched by `googleId` / `appleId`,
falling back to email), updates `lastLoginAt`, links the provider ID
if not already linked, and increments the login streak. If not found,
auto-registers a new user with a generated username
(`<FirstName>_<4-hex>`) and applies the optional referral code.
A provider name that could be mistaken for Azaman ("Names" below) is not an
error: the display name comes from the email's words instead, or is `null`.
Returns the standard `{ token, user }` envelope plus an `isNewUser`
boolean. Status `201` for new accounts, `200` for existing.

**Refusals.**
- `400` if `idToken` or `provider` missing / invalid.
- `400` if `email` is not present in the verified token claims.
- `401` if the Firebase token is invalid or expired.
- `409 P2002` on a race-condition double-tap (the second call sees
  the unique-constraint conflict and is told to use email login).
- `503` if `firebase-admin` is not initialised on the server.

**Dev fallback.** When `process.env.NODE_ENV !== 'production'` and
`firebase-admin` is not initialised, the controller decodes the token
**without** signature verification (UNSAFE — dev only) so local
end-to-end tests can run without service-account credentials.

---

## Marketplace ads — `/ads`

### `GET /ads/active` (public)
Query params: `type`, `crypto`, `amount`, `preferredPayment`. Returns the
marketplace feed with vendor reputation summary.

### `GET /ads/mine` (auth, read-only)
Vendor's own ads. Available to banned users.

### `POST /ads/create` (auth + ban guard)
Body: `{ type, crypto, pricePerUSD, margin, minLimit, maxLimit, paymentMethod, terms?, maxConcurrentTrades?, activeHoursStart?, activeHoursEnd? }`.

### `PUT /ads/:id/toggle` (auth + ban guard)
Flip ad status `ACTIVE` ↔ `OFFLINE`.

### `PUT /ads/:id/deactivate` (auth + ban guard)
Hard-deactivate an ad.

---

## P2P — `/p2p`  *(canonical V2 path)*

### `POST /p2p/ping` (auth + ban guard)
Body: `{ tradeId }`. Buyer pings vendor when
`vendorUnallocatedBalance < trade.amountCrypto`. Creates a 5-minute
`VENDOR_PRIORITY` notification with `actionPayload.action = 'PING_TOPUP'`.

### `POST /p2p/ping/accept` (auth + ban guard)
Body: `{ tradeId, topUpAmount }`. Atomically moves `topUpAmount` from
`availableBalance` → `vendorUnallocatedBalance`.

### `POST /p2p/underpayment` (auth + ban guard, vendor or admin)
Body: `{ tradeId, paidAmountFiat, intentional? }`. Releases the paid
fraction to the buyer, refunds the unpaid fraction to the vendor's
`availableBalance`. If `intentional === true`, applies a strike to the
buyer; the third strike triggers `BANNED_INDEF`.

### `POST /p2p/overpayment` (auth + ban guard, buyer)
Body: `{ tradeId, overpaidAmountUsdc }`. Drains the disputed amount from
the vendor (`vendorUnallocatedBalance` first, then `availableBalance`) into
`disputeEscrowBalance`. Trade transitions to `DISPUTED`.

### `POST /p2p/complete` (auth + ban guard) — **single source of truth**
Body: `{ tradeId }`. Releases assets with the V2 tiered margin split:

- `< $1,000 USDC` → 60% admin / 40% vendor
- `≥ $1,000 USDC` → 50% admin / 50% vendor

Admin cut is credited to `SystemProfitFees` and recorded in
`AdminProfitLog (source = 'P2P_MARGIN')`. Returns the buyer credit, vendor
cut, admin cut, and split breakdown.

---

## Trades — `/trades`

### `GET /trades/history` (auth, read-only)
The caller's trade history.

### `GET /trades/:id` (auth, read-only)
Returns full trade details including the V2 conversation messages.

### `POST /trades/initiate` (auth + ban guard)
Body: `{ adId, amountCrypto, amountFiat, paymentMethod }`. Smart-Queue
gated: if the ad is at `maxConcurrentTrades`, the request returns `202`
with a `TradeQueue` entry instead of creating the trade. On a normal
trade, vendor liquidity moves `availableBalance` →
`escrowLockedBalance` (V2 ledger).

### `POST /trades/upload-proof` (auth + ban guard, multipart)
Form: `tradeId`, `proof` (image). Buyer uploads payment proof. Trade →
`PAID`. Writes two messages in the V2 conversation:
`IMAGE_PROOF` (content = proof URL) and `SYSTEM_URGENCY` (content =
verification notice).

### `POST /trades/dispute` (auth + ban guard)
Body: `{ tradeId, reason }`. Trade → `DISPUTED`, broadcasts to all admins.

### `POST /trades/review` (auth + ban guard)
Body: `{ tradeId, isPositive, comment? }`. One review per (trade, reviewer).

> **Removed:** `POST /trades/release`. Use `POST /p2p/complete`.

---

## Finance — `/finance`

### `POST /finance/withdraw/fiat` (auth + ban guard)
Body: `{ amount, recipientPhone, network, accountName? }` where
`network ∈ {MTN, VODAFONE, AIRTELTIGO}` (advisory; the MTN MoMo
Disbursement API is the dispatch channel for all networks). Runs the
**Double-Check** ledger audit (`Sum(In) - Sum(Out) === availableBalance`).
On success, atomically:

- Debits `availableBalance` by `amount + 2 % exit fee`.
- Splits the 2 % exit fee: 1 % to the influencer (when `referredByCode`
  matches an `influencerCode`) + 1 % to `SystemProfitFees`; full 2 % to
  `SystemProfitFees` otherwise.
- **ARBITRAGE CAPTURE** — credits `amount` (the 98 % net principal) to
  `SystemMasterCrypto`. Azaman now permanently retains this USDC and
  liquidates it later at the OTC premium (§1 / §4 of
  `AZAMAN_MASTER_SOUL.md`). An `AdminProfitLog (source =
  'ARBITRAGE_SPREAD')` row records the capture.
- Debits `SystemFiatPool` by `amount` (the GHS being paid out to the user).
- Creates the fiat withdrawal transaction in `PENDING` while the external
  provider is settling. Provider `SUCCESS` atomically transitions it to
  `COMPLETED`; provider `FAILED` reverses only a still-PENDING reservation.

**r42 WAVE-2 — response at the commit boundary (202).** The route is
mounted behind the shared financial idempotency authority
(`Idempotency-Key` header; `RELEASE` policy + `releaseOn4xx`), so the
claim commits INSIDE the same ACID reservation transaction and the
customer response is sent AT the commit boundary — HTTP status `202`,
body status `PENDING`. Provider dispatch runs strictly AFTER the
response in a res-silent post-response phase:

- MoMo disbursement (`mtnDisbursementService.initiateTransfer`, UUID v4
  `X-Reference-Id`) and Kotani outcomes live in the
  `Withdrawal` / `TransactionHistory` / reconciliation state machines —
  a provider failure can NEVER masquerade as an HTTP outcome after the
  reservation committed, and no honest 500 exists post-commit.
- A same-key retry replays the stored WIRE bytes **byte-identically**
  and can never double-debit or dispatch twice.
- 4xx validation/risk failures roll the whole reservation back and
  release the claim, so the client may safely retry the same key.

Response (accepted, `202`) shape:

```
{
  "success": true,
  "status": "PENDING",
  "message": "Withdrawal request accepted. The payout is being processed — track it with this reference.",
  "reference": "<uuid-v4>",
  "data": {
    "reference":        "<uuid-v4>",
    "status":           "PENDING",
    "withdrawalId":     88,
    "transactionId":    1234,
    "amount":           "100.00000000",
    "exitFee":          "2.00000000",
    "totalDeducted":    "102.00000000",
    "payoutGhs":        "1245.00",
    "retailRate":       "12.45",
    "network":          "MTN",
    "destination":      "0541234567",
    "newBalance":       "898.00000000"
  }
}
```

The pre-WAVE-2 fields that described live dispatch state
(`systemFiatPool`, `systemProfitFees`, `systemMasterCrypto`,
`arbitrageCapture`, `fiatPoolLow`, `fiatPoolBalance`, `transaction`,
`disbursement`) are intentionally gone from the HTTP response: none of
them can honestly be known at the commit boundary. Track the payout via
`GET /withdraw/status/:reference` or the `withdrawal_progress` event;
operators see pool/fee state and dispatch outcomes in the admin
surfaces and reconciliation exception queue.

### `POST /finance/admin/liquidate-profits` (auth + ban guard + admin)
Body: `{ amountUsdc }`. Atomically moves USDC from `SystemProfitFees` →
`SystemFiatPool`. Writes an `AdminProfitLog` entry with
`source = 'ARBITRAGE_SPREAD'`.

### `POST /finance/webhook/deposit` — **retired (410 `DEPOSIT_WEBHOOK_RETIRED`)**
Previously credited a body-supplied `userId` with no authentication. It now
refuses every request before any read or write. Crypto deposits arrive only
through the verified Tatum webhook (`POST /finance/webhook/tatum`), which
resolves the owner from the `WalletAddress` registry.

### `POST /finance/webhook/mtn-disbursement` (no auth, **shared-secret guarded**) — *Phase B v2*
Header: `X-Mtn-Webhook-Secret: <MTN_WEBHOOK_SECRET>`.
Body (accepts either MTN's native shape or our normalized shape):
`{ reference | referenceId, status: 'SUCCESSFUL'|'FAILED'|'PENDING', providerTxId? | financialTransactionId?, message? | reason? }`.

Settlement webhook for the MTN MoMo Disbursement API. Idempotent —
`SUCCESSFUL` (or legacy `SUCCESS`) on a `COMPLETED` row is a no-op (the
GHS just landed in the user's MoMo wallet); `PENDING` is acknowledged
with `200` and no ledger mutation; `FAILED` triggers an atomic reversal
via `finance.service.reverseFiatWithdrawal` which:

1. Re-credits the user (`amount + exitFee`).
2. Unwinds the influencer split.
3. **Decrements `SystemMasterCrypto`** by `amount` (the captured USDC
   never actually became Azaman's because the user is being refunded).
4. Re-credits `SystemFiatPool` by `amount`.
5. Marks the `TransactionHistory` row `FAILED`.
6. Writes negative-amount `AdminProfitLog` rows (one `EXIT_FEE`, one
   `ARBITRAGE_SPREAD`, both with `isSubsidized = true`).

Refuses to mutate if `MTN_WEBHOOK_SECRET` is unset (503).

### `POST /finance/webhook/moolre-disbursement` (no auth, **secret OR HMAC guarded**) — *Moolre primary off-ramp*
Settlement webhook for the **primary** off-ramp (Moolre), bound under the
same app-key as MTN. Same idempotent `PENDING / SUCCESSFUL / FAILED`
semantics and the same `reverseFiatWithdrawal` reversal as the MTN webhook
above. Moolre wraps the payload in its universal envelope
`{ status, code, message, data, go }`; the handler reads transaction fields
from `data` (falling back to the top-level body if already flattened).

**Authentication (accepts either):**
1. Shared secret — `X-Moolre-Webhook-Secret: <MOOLRE_WEBHOOK_SECRET>`.
2. HMAC-SHA256 — `hex(HMAC(MOOLRE_WEBHOOK_SECRET, rawBody))` in any of
   `X-Moolre-Signature` / `X-Signature` / `X-Webhook-Signature`, compared
   in constant time against the raw request body.

Returns `401` if neither header is present or verification fails; `503` if
`MOOLRE_WEBHOOK_SECRET` is unset (the server also logs a `[STARTUP]` warning
at boot).

**Real-time progress:** on each callback the handler emits a
`withdrawal_progress` Socket.io event to `user_<id>` (PROCESSING on
`PENDING`, COMPLETED on success, FAILED on the reversal path) so the Flutter
`WithdrawalProgressSheet` updates instantly. See **Real-time events**.

### `GET /finance/fiat-pool-status` (public, read-only) — *Phase B*
Returns the live `SystemFiatPool` balance with a tier classification
(`HEALTHY` ≥ threshold, `LIMITED` ≥ ½ × threshold, `CRITICAL` below).
The frontend uses this to render the "limited fiat" tag in the withdraw
sheet before the user submits.

```
{
  "success": true,
  "data": {
    "balance":    4520.30,
    "threshold":  5000,
    "status":     "LIMITED",
    "lastUpdate": "2026-..."
  }
}
```

### `POST /finance/withdraw/fiat` (Phase B body extension)
The fiat withdrawal endpoint now requires Kotani Pay V3 dispatch metadata
in addition to the amount:

```
{ "amount": 100, "recipientPhone": "0541234567", "network": "MTN", "accountName": "..." }
```

`network ∈ {MTN, VODAFONE, AIRTELTIGO}`. The 2 % exit fee + 1 %/1 %
influencer split semantics are unchanged. Since r42 WAVE-2 the payout is
dispatched to Kotani strictly AFTER the accepted `202` response; a
gateway rejection is recorded against the `Withdrawal` /
reconciliation state machines (definitive rejections reverse via
`reverseFiatWithdrawal` in the post-response phase) and is never
surfaced as a synchronous `502 GATEWAY_REJECTED` anymore.

---

## Deposits — `/deposit`

### `POST /deposit/fiat/initiate` (auth + ban guard) — *new*
Body: `{ amountGhs, provider }` where `provider ∈ {MTN_MOMO,
VODAFONE_CASH, AIRTELTIGO, BANK_TRANSFER}`. Creates a `PENDING`
`TransactionHistory` row using a unique `reference` as the idempotency
key. Returns the reference and human-readable instructions for the user.

### `POST /deposit/fiat/webhook` (no auth, **shared-secret guarded**) — *new*
Header: `X-Azaman-Webhook-Secret: <FIAT_WEBHOOK_SECRET>`.
Body: `{ reference, amountGhs, providerTxId?, status? }`. Idempotent — a
duplicate `reference` is a no-op. On the first call: re-quotes at the
**live** `liveUsdToGhs`, credits `availableBalance`, transitions
`TransactionHistory.status` → `COMPLETED`, emits `deposit_success`. If
`status !== 'SUCCESS'`, the row is marked `FAILED`. **Refuses to credit if
`FIAT_WEBHOOK_SECRET` is not set on the server.**

### `POST /deposit/webhook/tatum` (no auth, **HMAC-guarded**) — *Phase C*
Header: `x-payload-hash: <HMAC-SHA512 of body using TATUM_WEBHOOK_SECRET>`.
Body (Tatum ADDRESS_TRANSACTION shape):
`{ address, txId, amount, asset, chain, blockNumber?, ... }`.
Also accepts legacy shape: `{ address, txHash, amount, userId }`.

Polygon (MATIC) crypto deposit webhook listener. When USDC lands on a
user's derived HD wallet address:

1. Verifies the HMAC-SHA512 signature against `TATUM_WEBHOOK_SECRET`.
2. Looks up the user by `address` → `User.tatumPolygonAddress`.
3. Inside `prisma.$transaction`:
   - Credits `user.availableBalance` by `amount`.
   - Credits `SystemMasterCrypto` (swept funds land in treasury).
   - Credits `SystemHotWallet` (on-chain hot wallet balance).
   - Writes `TransactionHistory(DEPOSIT_CRYPTO, COMPLETED, txHash)`.
   - Writes a notification.
4. Emits `deposit_success` via Socket.io.

Idempotent on `txId`/`txHash`. Non-USDC assets are silently acknowledged
(200) with `ignored: true`. Unmatched addresses return 200 (treasury sweep
acknowledgement). Refuses to credit if `TATUM_WEBHOOK_SECRET` is unset (503).

```json
{
  "success": true,
  "data": {
    "userId": 42,
    "amountUsdc": 100.0,
    "txHash": "0xabc...",
    "address": "0x...",
    "network": "Polygon",
    "newBalance": 1100.0
  }
}
```

> **Removed:** `POST /deposit/transfer`. Use `POST /chat/transfer`.

---

## Wallet — `/wallet`

### `POST /wallet/withdraw` (auth + ban guard)
Body: `{ amount, destination, networkPref }`. External crypto withdrawal
flow. Runs Double-Check before debiting.

### `GET /wallet/history` (auth, read-only)
Withdrawal history.

### `GET /wallet/withdraw/status/:withdrawalId` (auth, read-only)
Owner-scoped status for one saved-payout `Withdrawal` queue row (the
Flutter "crypto wallet" mode's progress surface). Resolved by PRIMARY
KEY scoped to the requester — never an amount/timestamp heuristic.
`404` for both foreign and nonexistent ids (no existence oracle),
`400` for malformed ids.

```json
{
  "success": true,
  "withdrawal": {
    "id": 123,
    "status": "PENDING",
    "amount": 25,
    "destination": "0x...",
    "payoutMethod": "MOBILE_MONEY",
    "providerTxId": null,
    "createdAt": "2026-09-26T10:00:00.000Z",
    "updatedAt": "2026-09-26T10:00:00.000Z"
  }
}
```
`status` ∈ `PENDING | PROCESSING | COMPLETED | FAILED | REJECTED |
NEEDS_MANUAL_REVIEW`.

### `POST /wallet/saved` (auth + ban guard)
Add a saved external wallet (whitelist).

### `GET /wallet/saved` (auth, read-only)
List saved wallets.

### `DELETE /wallet/saved/:id` (auth + ban guard)
Remove a saved wallet.

### `POST /wallet/deposit/initialize` (auth + ban guard)
Initialize a fiat-deposit session (Phase 16 gateway).

### `GET /wallet/deposit-address/polygon` (auth, read-only) — *Phase C*
Returns the user's unique Polygon USDC deposit address. On first call,
derives the address from the platform's HD wallet xpub using
`userId` as the derivation index (via Tatum API or mock fallback),
persists it to `User.tatumPolygonAddress`, and subscribes the address
to Tatum's webhook notification system.

Subsequent calls return the cached address from the DB (no API call).

```json
{
  "success": true,
  "data": {
    "address": "0x...",
    "derivationIndex": 42,
    "source": "MOCK",
    "isNew": false,
    "network": "Polygon (MATIC)",
    "token": "USDC",
    "warning": "Only send USDC on the Polygon network to this address..."
  }
}
```

---

## External Crypto Withdrawal — `/withdraw`

### `POST /withdraw/crypto` (auth + ban guard) — *Phase C update*
Body: `{ amount, destination, network? }`. `destination` must be a valid
Polygon address (`0x` + 40 hex chars).

**V2 Blueprint Gas Fee Policy:** The user bears **100%** of the MATIC/POL
network gas fee. The fee is deducted FROM the withdrawal amount:
- User requests `amount` USDC withdrawal.
- Backend fetches live MATIC/USD rate from CoinGecko.
- `gasFeeUsdc = POLYGON_GAS_FEE_MATIC (0.05) × maticUsdcRate`.
- `netPayout = amount - gasFeeUsdc` (what actually arrives on-chain).
- `amount` is debited from `availableBalance`.
- `netPayout` is debited from `SystemHotWallet`.
- `gasFeeUsdc` is credited to `SystemProfitFees` as operational revenue
  and recorded in `AdminProfitLog (source = 'GAS_FEE_REVENUE')`.
- Transaction is broadcast to Polygon via Tatum (best-effort).

Returns `503 CRYPTO_EXECUTION_NOT_ENABLED` (no debit) when the custody
execution gates are off, `503 CRYPTO_EXECUTION_NOT_CONFIGURED` (no
debit) on preflight failure, and `400` if `amount` is too low to cover
gas. A failed/unreachable oracle is NOT an error — the 0.55 fallback
rate is used and disclosed in `data.maticUsdcRate`.

**r42 WAVE-2 — response at the commit boundary (202).** The route is
mounted behind the shared financial idempotency authority
(`Idempotency-Key` header; `RELEASE` policy + `releaseOn4xx`). The
reservation (conditional customer debit + conditional `SystemHotWallet`
treasury debit + PENDING `TransactionHistory` with **no tx hash** +
`CustodyExecution` + double-entry ledger reservation + restricted
obligation + the COMMITTED `FinancialOperation` claim with the WIRE
bytes) lands atomically, and the accepted `202 PENDING` response is
sent AT that commit. KMS/Tatum submission runs strictly AFTER the
response: the HTTP body can never contain a `txHash` (hashes exist only
from real chain evidence), a same-key retry replays the exact stored
bytes with no second debit/execution/submission, and the execution
outcome lives in the `CustodyExecution` lifecycle (SIGNING → BROADCAST
→ CONFIRMED / FAILED / RECONCILIATION_REQUIRED) + `custodyRecoveryWorker`.

Response (accepted, `202`) shape:

```json
{
  "success": true,
  "status": "PENDING",
  "message": "Withdrawal accepted. The on-chain transfer is being processed and will complete once confirmed on Polygon.",
  "data": {
    "status": "PENDING",
    "executionId": 12,
    "transactionId": 1234,
    "withdrawalAmount": "50.000000",
    "gasFeeMatic": 0.05,
    "maticUsdcRate": 0.55,
    "gasFeeUsdc": 0.0275,
    "netPayout": "49.972500",
    "gasFeePolicy": "USER_BEARS_100_PERCENT",
    "destination": "0x...",
    "network": "Polygon",
    "newBalance": "450.000000"
  }
}
```

### `GET /withdraw/status/:reference` (auth) — *Moolre progress popup*
Owner-only status lookup for the real-time withdrawal progress sheet.
`reference` is the canonical idempotency UUID minted in `fiatWithdrawal`
and stored as `TransactionHistory.txHash`. Acts as the **5s polling
fallback** for the `withdrawal_progress` Socket.io event (see Real-time
events). Returns `404 NOT_FOUND` if no `WITHDRAWAL_FIAT` row with that
`txHash` belongs to the requester. The mirror `Withdrawal` row is
resolved through the DURABLE `Withdrawal.transactionHistoryId` link the
reservation writes — never by an amount/timestamp heuristic, so two
same-amount withdrawals seconds apart can never cross-associate. The
amount is reported as `amountUsdc` (the reservation currency), not GHS.

Maps `TransactionHistory.status` → a user-facing `{stage,label,pct}`
triple:

| status      | stage        | label                            | pct |
|-------------|--------------|----------------------------------|-----|
| `PENDING`   | `PROCESSING` | Sending to your MoMo wallet...   | 40  |
| `COMPLETED` | `COMPLETED`  | Money sent successfully!         | 100 |
| `FAILED`    | `FAILED`     | Transfer failed. Refund issued.  | 0   |
| (other)     | `PROCESSING` | Processing...                    | 20  |

```json
{
  "success": true,
  "reference": "<uuid-v4>",
  "status": "PENDING",
  "stage": "PROCESSING",
  "label": "Sending to your MoMo wallet...",
  "pct": 40,
  "amountUsdc": 100,
  "recipient": "233XXXXXXXXX",
  "providerTxId": null,
  "updatedAt": "2026-06-12T10:00:00.000Z"
}
```

> Note: `POST /finance/withdraw/fiat` (and the `/api/withdraw/fiat` alias)
> now return `reference` at the **top level** of the success body (in
> addition to `data.reference`) so the Flutter `WithdrawalProgressSheet`
> can open immediately and subscribe without parsing the message string.

---

## Chat — `/chat`

### `GET /chat/:tradeId` (auth, read-only)
Trade conversation history.

### Sending a message once

Every way of sending a text message takes an optional `localId`, the sender's
own name for the message (the friend sockets also read it from `tempId`). Send
it again with the same `localId` after a lost answer: the server keeps one
message for each (sender, conversation, `localId`) and answers with the first
one, with the same id and the same shape. A repeat is not broadcast, pushed or
counted as unread again. Over sockets only the connection that sent the repeat
gets the ack and the message; over REST the status is the one the first send
had.

- `localId` is a string of 1 to 100 plain characters (a UUID fits). Anything
  else is refused with `INVALID_LOCAL_ID` and nothing is stored. The older
  `send_friend_message` ignores a `tempId` it cannot use, as it always did.
- Without a `localId` nothing is compared: every send is a new message.
- A refused send names the message it refuses: `friend_error`, `group_error`,
  `chat_error` and `message_error` carry the `localId` that was sent, when
  there was one.
- Covered: trade, friend, group, ticket and conversation messages. Money
  messages keep their own `clientRequestId`.

### `POST /chat/send` (auth + ban guard)
Body: `{ tradeId, message, localId? }`.

### `POST /chat/upload` (auth + ban guard, multipart)
Form: `tradeId`, `screenshot`. Writes an `IMAGE_PROOF` message.

### `POST /chat/transfer` (auth + ban guard) — *V2 canonical*
Body: `{ recipientId | username | influencerCode, amountUsdc, note? }`.
Atomic in-chat USDC transfer. Lazy-creates a `PERSONAL` conversation,
upserts mutual `Contact` rows, writes a `PAYMENT_TRANSFER` message,
fires FCM if the recipient is offline.

### `POST /chat/upload-media` (auth, multipart)
Lightweight media upload. Returns `{ mediaUrl }`; the message persistence
is handled separately by the socket `send_message` event.

---

## Notifications — `/notifications`

### `GET /notifications/` (auth, read-only)
The caller's notifications. Supports `?category=GENERAL|SECURITY_ACCOUNT|VENDOR_PRIORITY|ADMIN_SYSTEM`.

### `GET /notifications/unread-count` (auth, read-only)
Returns `{ unreadCount }`.

### `PATCH /notifications/:id/read` (auth + ban guard)
### `PATCH /notifications/read-all` (auth + ban guard)

---

## Notices of a business — `/business/notifications`

Read by the owner (all of them) and by active staff who hold
`notifications.view` (only those of the work they hold a right for: orders with
`orders.*`, bookings with `reservations.*`, tables with `restaurant.dinein.manage`
or `restaurant.floor.serve`, and so on; the list is
`services/businessNoticeReaders.js`). `403` when none of them is theirs. Notices
about the business itself (papers, penalties, trust) stay with the owner.
"Read" belongs to the person: a member of staff reading one leaves it unread for
the owner and for everybody else.

### `GET /business/notifications?limit=&cursor=&unreadOnly=` (auth)
`{ notifications, hasMore, nextCursor, unreadCount }`, newest first.
### `GET /business/notifications/unread-count` (auth)
`{ count }`.
### `POST /business/notifications/read/:id` and `POST /business/notifications/read-all` (auth)

A table that asks for its bill (`POST /dine-in/tabs/:tabId/request-bill`) also
sends `waiter_bill_asked { tabId, tableLabel, text }` and a push of type
`WAITER_BILL_ASKED` to the waiter of that table; to everybody on duty who may wait
on it when nobody looks after it yet; and a push to the owner when nobody is on duty.

---

## Message actions — `/messages`

Search, pins, stars and forwarding for direct, group and trade messages.
`:context` is `direct`, `group` or `trade`.

A star is private: `isStarred` in any message read or search result is the
caller's own star, and nobody else is told or shown it.

### `PATCH /messages/:context/:id/star` (auth)
Adds or removes the caller's star. Returns `{ success, data: { id, isStarred } }`.
404 when the caller cannot read the message, 503 `STARS_UNAVAILABLE` while the
storage is missing.

### `GET /messages/starred` (auth, read-only)
The messages the caller starred, newest message first, up to 100 of each
context, only from conversations they can still read. 503 as above.

---

## Names that could be mistaken for Azaman

Every route that sets a name other people see refuses one that reads as Azaman
or its staff: `400 { success: false, code, message }`. `message` is a sentence to
show as it is. Nothing is saved.

| `code` | The name |
|---|---|
| `NAME_USES_AZAMAN` | has "Azaman" in it, however it is spelled |
| `NAME_LOOKS_OFFICIAL` | claims a staff role: admin, moderator, support, customer care, helpdesk, official, staff, verified, treasury, system and the like |
| `NAME_HAS_BADGE_SYMBOL` | has a tick, badge, medal, shield or crown |
| `NAME_HAS_HIDDEN_CHARACTERS` | has invisible, direction-changing or icon-font characters |

- Case, accents, look-alike letters and digits, spaces and punctuation make no
  difference. Ordinary emoji are fine.
- For a person (username, display name) a staff word anywhere is refused. For a
  group, business or other thing it is refused only when the name says nothing
  else: "Customer Support" is refused, "Youth Support Group" is not. "Verified"
  is always refused.
- Admins, people with a team role (`/admin/team`), and the businesses, groups and
  so on that they own may use these names.
- A name someone already has stays, and sending it again unchanged is accepted.
- Covered: `/auth/register`, `/handles/*`, `/auth/sso` (which never refuses),
  `PUT /users/profile`, `/group-chats` (create and rename), `POST /susu` (the code
  is in `errorCode`, as on every Susu route), `POST /shared-vaults`,
  `POST /tickets`, `POST /stories/highlights`, `/business/register`,
  `PATCH /business/profile` (`businessName`, `rideLiveryName`) and a loyalty
  programme's name.

---

## Business invoices — `/business/invoices`

A cedi invoice (`currency: "GHS"`) carries its money in the `*Ghs` fields; its
`*Usdc` fields are zero and are never shown. Azaman takes no payment for one:
the customer pays the shop directly and the shop records it here.

### `GET /business/invoices/:invoiceId` (auth; the customer, or the shop with `invoices.view` / `invoices.manage`)
`{ success, invoice, outsidePayment? }`. `invoice.businessProfile.accentColor` is
the shop's own colour (`"#14513F"`) or null, here and in `GET /users/invoices`.
`invoice.paymentMethod` is `CASH`, `MOMO` or `BANK` when the shop marked it paid.
`outsidePayment` is sent to the shop only:
`{ methods, canMark, canUndo, undoUntil, recorded: { method, by, note, at } | null }`.
When it is missing the server has no such actions, so do not offer them.

### `POST /business/invoices/:invoiceId/mark-paid` (auth + ban guard, `invoices.manage`)
Body `{ method: "CASH" | "MOMO" | "BANK", note? }` (note: the shop's own, at most
300 characters, never sent to the customer). A SENT cedi invoice becomes PAID with
`customerPaidGhs` = its total. No balance, ledger, fee, reward or volume changes.
`{ success, invoice }`; a repeat answers the same invoice with `alreadyPaid: true`.
Refusals: 400 `INVALID_METHOD`, `INVALID_NOTE`; 404 `INVOICE_NOT_FOUND`; 409
`INVOICE_STATE_CHANGED` (a draft or a cancelled one), `INVOICE_NOT_IN_CEDIS`,
`INVOICE_BELONGS_TO_TAB` (paid at the till).

### `POST /business/invoices/:invoiceId/undo-paid` (auth + ban guard, `invoices.manage`)
Body `{ note? }`. Within 24 hours of the mark the invoice is SENT again. A repeat
answers it with `alreadyOpen: true`. 409 `UNDO_WINDOW_PASSED`, `PAID_IN_AZAMAN`,
`INVOICE_BELONGS_TO_TAB` or `INVOICE_STATE_CHANGED`.

---

## Selling from a story — `/stories`

A business may post only so many stories that sell something (`offers`: products,
rooms or trips) in one day. Ordinary stories never count. The number is the
setting `story.productsPerDay`, changed at `PUT /admin/expiry-windows/:key`
(`platform.settings`, audited): 5 until somebody changes it, 1 to 50, for
everybody or for one business. The day is the day in Accra. A deleted story
still counts for its day.

### `GET /stories/selling?businessProfileId=` (auth, read-only)
`{ success, maxItems }`: the most items one story takes. With
`businessProfileId` (the owner, or staff with `marketing.publish`; 403
otherwise) also `today`: `{ limit, used, left, opensAt }`, where `opensAt` is the
next midnight in Accra. `today` is null when it could not be read, and missing on
a server that has no limit: say nothing about a count then.

### `POST /stories` with `offers`
201 `{ success, story, today }`. When nothing is left: 409
`{ success: false, code: "STORY_LIMIT_REACHED", message, today }`; nothing is
posted. The server decides: a client shows `today` and never refuses by itself
from an old one.

### What each item says of itself: `about`
Every item in a story's `offers` that can be shown carries `about`, one line of
90 characters at most, for the words under the picture: the first line of a
product's description, or for how many guests a room is. Null when the shop wrote
nothing. A trip has no `about`; it has `departureAt`.

---

## Team badges — `teamBadge`

The mark beside the name of someone from the Azaman team. The value is
`"ADMIN"`, `"DEV"` or `null`; an app treats a missing or unknown value as
`null` and shows nothing.

- `ADMIN`: an Azaman admin. It follows the account's role and cannot be set.
- `DEV`: someone an admin has given the team role `DEV` (see `/admin/team`).
  Someone who is both shows `ADMIN`.
- A suspended or closed account shows `null`.
- It is decoration. It grants nothing, and nothing may read it to decide what a
  person can do. It is not a group's own `ADMIN` member role.
- If it cannot be read, the answer still comes, with `null`.

Where it is sent:

- `teamBadge` on the person: the friends list, friend requests (and their live
  events), people search, the chat list, chat start, chat header, chat info and
  profile, public profile, message senders, groups (members, join requests and
  message senders), `GET /users/lookup/:azamanId`, `POST /users/discover`,
  `GET /contacts/recent`, `POST /contacts/sync` and `GET /blocks`.
- `senderTeamBadge` on a message that names its sender in flat fields
  (`senderUsername` or `senderName`): the live copies sent by the socket
  events, message search, starred messages and `/conversations`.

A chat with a business shows the business, so its staff carry no badge.

---

## Friends — `/friends`  *(social CRUD + 1:1 DM + peer transfer)*

> **Path note:** the 1:1 direct-message routes live under `/api/friends/chat/*`,
> NOT `/api/messages/*`, which holds only the message actions (below).

### Discovery

#### `GET /friends/search?q=<query>` (auth, read-only)
Returns up to 20 matching users. Searches by username (case-insensitive
contains) and by numeric Azaman UID. Each result is enriched with the
caller's existing `friendshipStatus` (`PENDING|ACCEPTED|REJECTED|BLOCKED|null`)
and `isFriendRequestSender` so the FE can render the correct CTA. Excludes
self and `isDeleted = true` accounts. Returns `400` if `q` is shorter than
2 chars.

#### `GET /friends/profile/:userId` (auth, read-only)
Public profile preview for the friend-request review screen. Returns
`{ id, username, profilePictureUrl, tradesCompleted, completionRate,
positiveReviews, negativeReviews, isVerified, loyaltyTier, memberSince }`.

### Requests

#### `POST /friends/request` (auth)
Body: `{ addresseeId, message? }`. Refuses self-add (`400`), already-accepted
duplicate (`409`), already-pending (`409`), `BLOCKED` relationship (`403`).
Auto-revives `REJECTED` rows by re-`PENDING`-ing them. Sends a `GENERAL`
notification + emits `friend_request_received` to `user_<addresseeId>`.

#### `GET /friends/requests` (auth, read-only)
Incoming `PENDING` friend requests. Pagination: `?page=1&limit=20`. Returns
`{ requests, total, page, limit }`. Each request is enriched with
`requester.isVerified`.

#### `GET /friends/requests/sent` (auth, read-only)
Outgoing `PENDING` friend requests.

#### `PUT /friends/request/:id/accept` (auth)
`PENDING → ACCEPTED`. Caller must be the `addresseeId`. Sends a notification
+ emits `friend_request_accepted` to the original requester. `409` if the
request is no longer pending.

#### `PUT /friends/request/:id/reject` (auth)
`PENDING → REJECTED`. Caller must be the `addresseeId`. `409` if no longer
pending.

### Friends list

#### `GET /friends?cursor=<friendshipId>&limit=20` (auth, read-only) — *Phase I*
Cursor pagination by `Friendship.id`, ordered `[updatedAt DESC, id DESC]`.
Each row contains: `friendshipId`, `friend` (id, username, profilePictureUrl,
tradesCompleted, completionRate, kycStatus, isVerified), `latestMessage`
(content/createdAt/isFromMe — content shows `[TYPE]` for non-text messages),
`unreadCount`, `friendSince`. Wire envelope: `{ success, friends, count,
nextCursor, hasMore, limit, page?, total? }`. Each row also carries
`blockedByMe`: the caller has blocked this friend. It never tells the other
person that they are blocked.

**Phase I performance note.** Two-query enrichment (was 2N+1 before):
one `findMany distinct: ['friendshipId']` for latest messages (Postgres
`DISTINCT ON`, served by `DirectMessage(friendshipId, createdAt DESC)`
index) plus one `groupBy` for unread counts. Friend-list cursor caveat:
`Friendship.updatedAt` is mutated by every DM and peer transfer, so a
friend whose `updatedAt` bumps mid-pagination can skip or duplicate
across pages. Friend-list scale (rarely > 1 page) makes this a
non-issue in practice.

#### `DELETE /friends/:id` (auth)
Hard-deletes the `Friendship` row. Either participant may delete.

### Direct messaging — `/friends/chat/*`

> Mounted under `/api/friends/chat/*`. Permanent personal conversations
> (V2 §5 dual-chat system: trade chats live under `/chat/*` and are
> ephemeral; these are permanent and tied to `friendshipId`).

#### `GET /friends/chat/unread-count` (auth, read-only)
Returns `{ unreadCount }` aggregated across all of the caller's
friendships.

#### `GET /friends/chat/:friendshipId/messages?cursor=<id>&limit=20` (auth, read-only) — *Phase I*
Cursor pagination, ordered `[createdAt DESC, id DESC]`. Each message:
`{ id, senderId, receiverId, content, messageType, mediaUrl?,
transferAmount?, transferStatus?, isRead, createdAt }`.

#### `POST /friends/chat/:friendshipId/messages` (auth + ban guard)
Body: `{ content, messageType?, mediaUrl?, transferAmount?, transferType?, localId? }`.
The answer carries `localId`; see "Sending a message once" under `/chat`.
`messageType` defaults to `TEXT`. Sends a `new_personal_message` socket event
to the receiver's `user_<id>` room and bumps `Friendship.updatedAt`. Refuses
if the friendship is not `ACCEPTED` (`403`).

#### `PUT /friends/chat/:friendshipId/read` (auth)
Marks every unread message in the conversation (where the caller is the
receiver) as `isRead = true`. Returns `{ markedCount }`.

#### `GET /friends/chat/:friendshipId/info` (auth, read-only)
Conversation metadata: friend profile, friendship dates, total message
count, unread count.

### Peer transfers — `/friends/transfer/*`

> In-friendship USDC send/request flow. Idempotent on
> `clientRequestId` / `X-Idempotency-Key`. Both sender and receiver get
> `TransactionHistory` rows. See `peerTransferController.js` for the
> three-layer idempotency proof (Phase A2).

#### `POST /friends/transfer/send` (auth + ban guard)
Body: `{ friendshipId, amountUsdc, note?, clientRequestId? }`. Atomic
debit/credit inside `prisma.$transaction` with the Double-Check audit.
Returns `200` with the existing transfer row if `clientRequestId` (or
the `X-Idempotency-Key` header) matches a prior call. Sends a
`TRANSFER_SENT` direct message. Refuses on insufficient funds (`400
INSUFFICIENT_FUNDS`).

#### `POST /friends/transfer/request` (auth + ban guard)
Body: `{ friendshipId, amountUsdc, note?, clientRequestId? }`. Creates a
`PENDING` `PeerTransfer` row + writes a `TRANSFER_REQUEST` direct message.
The receiver fulfils via `PUT /friends/transfer/:id/fulfill` or declines
via `/decline`. No funds move until fulfilment.

#### `GET /friends/transfer/pending` (auth, read-only)
Outstanding requests sent to the caller (request type, status `PENDING`).

#### `GET /friends/transfer/history/:friendshipId` (auth, read-only)
Full per-friendship transfer ledger.

#### `GET /friends/transfer/:id` (auth, read-only)
Single transfer detail.

#### `PUT /friends/transfer/:id/fulfill` (auth + ban guard)
Body: optional `clientRequestId`. Atomic debit (caller) / credit (requester),
moves the row to `COMPLETED`, emits `peer_transfer_completed` socket events
to both rooms. Idempotent on `txHash = PEER_FULFILL_*_<transferId>` — a P2002
unique conflict returns `200` with the existing row.

#### `PUT /friends/transfer/:id/decline` (auth)
Moves a `PENDING` request to `DECLINED`. No ledger movement.

---

## Blocking — `/blocks`

One block, made by either person, stops contact between the two in both
directions. The refused sender gets
`403 { success: false, code: "CANNOT_CONTACT", message: "You cannot send this to them." }`
whoever made the block, so the answer never says who blocked whom. A refused
socket event carries the same `code` and `message`.

- Refused both ways: direct messages (story replies, stickers, media and
  forwards are direct messages), changes and reactions to them, friend requests
  and accepting one, requests for money, sending money, gifts, money tickets,
  calls, being added to a group, a Susu circle, a stay or a shared bill.
- Hidden both ways: personal stories, presence, last seen, typing and read
  receipts, people search, contact matching and Azaman ID lookup (which answer
  as for someone who does not exist).
- Not affected: the friendship and its messages, money already asked for, owed
  or in flight, shared groups, trades, store orders and bookings.
- Nobody is told. No push goes to the person who blocked for anything the
  blocked person does directly to them.

#### `GET /blocks` (auth, read-only)
`{ success, blocks: [{ user: { id, username, displayName, profilePictureUrl, teamBadge }, blockedAt }] }`,
newest first. Only the caller's own blocks.

#### `POST /blocks` (auth)
Body: `{ userId }`. Returns `{ success, blocked: true }`; repeating it changes
nothing. `400` for the caller's own id, `404` for an unknown account.

#### `DELETE /blocks/:userId` (auth)
Returns `{ success, blocked: false }`, also when there was no block.

---

## Privacy — `/users/me/privacy-choices`

Who may see and reach the caller. One saved answer, asked by the routes and by
the live socket events. A block always comes first.

#### `GET /users/me/privacy-choices` (auth, read-only)
`{ success, data: { lastSeen, readMarks, friendRequests, groupAdds, stories }, options }`.
Someone who never chose gets the defaults. `options` lists the values each field
takes.

| Field | Values | Default |
| --- | --- | --- |
| `lastSeen` | `EVERYONE`, `FRIENDS`, `NOBODY` | `FRIENDS` |
| `readMarks` | `true`, `false` | `true` |
| `friendRequests` | `EVERYONE`, `FRIENDS_OF_FRIENDS`, `NOBODY` | `EVERYONE` |
| `groupAdds` | `EVERYONE`, `FRIENDS`, `NOBODY` | `EVERYONE` |
| `stories` | `FRIENDS`, `CLOSE_FRIENDS`, `NOBODY` | `FRIENDS` |

#### `PUT /users/me/privacy-choices` (auth)
Body: any of the fields. What is not sent keeps its value. The answer is the
same as the read. `400 NOTHING_TO_UPDATE`, `400 INVALID_VALUE`,
`503 PRIVACY_UNAVAILABLE` when choices cannot be saved.

What each one does:

- `lastSeen`: `GET /users/:id/status` answers `isOnline: false, lastSeenAt: null`
  to someone who may not see it, the same as for a block. Show "—" for a null
  `lastSeenAt`, not "offline since". `user_online` and `user_offline` go only to
  the people who may see it. The "is looking at this ticket" notice and typing
  are not covered.
- `readMarks`: works both ways. While either of two people has it off, neither
  gets a live read event and neither's own messages say they were read
  (`isRead: false`, `status: "delivered"`). In a group, someone with it off is
  not listed as having read, and sees only their own mark. Unread counts are not
  affected. Turning it on again shows the marks of earlier messages. Staff team
  chat is not covered.
- `friendRequests`: `POST /friends/request` answers `403 FRIEND_REQUESTS_CLOSED`.
  A request that already waits is not removed.
- `groupAdds`: creating a group, adding a member, proposing one and approving a
  proposal answer `403 GROUP_ADDS_CLOSED` with `userIds`, the people who do not
  allow it. Nobody is added. The person proposing is the one who is checked, not
  the admin who approves. A Susu invitation is not covered, because the person
  accepts it themselves.
- `stories`: `CLOSE_FRIENDS` is the caller's list at `/stories/close-friends`.
  A friend who may not see them gets no `new_story`, finds nothing in the feed or
  the highlights, and a view is not recorded. Stories posted for a business stay
  public.

---

## Reports — `/reports`

#### `POST /reports` (auth)
Body: `{ targetType, targetId, reason, details? }`.

- `targetType`: `USER`, `DIRECT_MESSAGE`, `GROUP_MESSAGE`, `GROUP`, `STORY`,
  `BUSINESS_STORY`, `BUSINESS` (its id or `BIZ-` number), `REVIEW`, `PRODUCT`.
- `reason`: `SPAM`, `SCAM`, `HARASSMENT`, `HATE`, `NUDITY`, `VIOLENCE`,
  `CHILD_SAFETY`, `IMPERSONATION`, `OTHER`.
- `details`: optional, at most 500 characters.

`201 { success, report: { id, status: "OPEN" } }`. Reporting the same thing
again before staff finish answers `200` with the same report, whose status is
`REVIEWING` once somebody has picked it up. `404 TARGET_NOT_FOUND` when the
caller cannot see the target, the same as when it does not exist. `400` with
`INVALID_TARGET`, `INVALID_REASON`, `INVALID_DETAILS` or `CANNOT_REPORT_SELF`.
The report keeps a copy of what was reported; the reported person is not told.

---

## Support — `/support`

Writing to Azaman from the app. Everyone reads their own conversations only. A
suspended account may use these routes.

A conversation is `{ id, reference, kind, topic, status, createdAt,
lastMessageAt, unread, lastMessage: { fromSupport, text, hasImage, at } }`.
- `reference`: what people quote, like `S-1042`.
- `kind`: `PROBLEM` or `FEEDBACK`. `topic`: `PAYMENTS`, `ORDER`, `TRIP_OR_STAY`,
  `ACCOUNT`, `BUSINESS` or `OTHER`.
- `status`: `NEW` (nobody has answered yet), `OPEN` (the person is owed an
  answer), `WAITING` (Azaman waits for the person) or `SOLVED`.

A message is `{ id, fromSupport, text, imageUrl, createdAt, seenBySupport }`.
`seenBySupport` is `null` on Azaman's own messages. Who answered is not said.

`desk` is `{ someoneOn, nextOnAt }`: whether someone is on now and, if not, when
the next shift starts. `nextOnAt` is `null` when no shift says.

#### `GET /support?cursor=` (auth)
`{ success, desk, conversations, nextCursor }`, the newest message first, 20 a page.

#### `POST /support` (auth)
Body: `{ kind, topic, text, sendOnceId, imageUrl?, link?: { type, id } }`.
- `text`: at most 4000 characters.
- `sendOnceId`: the client's own id for this form, at most 100 characters. The
  same id again answers `200` with the conversation already kept.
- `imageUrl`: a picture already uploaded to Azaman (`POST /chat/upload/image`).
- `link`: `ORDER`, `STAY`, `TRIP` or `PAYMENT` with the id of one of the
  person's own; `404 LINK_NOT_FOUND` for anyone else's.

`201` with `{ success, created, conversation, messages, olderCursor, desk }`.
`429 SUPPORT_LIMIT` after 5 new conversations in a day, or 20 messages in an
hour or 60 in a day.

#### `GET /support/:id?cursor=` (auth)
The same answer without `created`; `conversation` also has `link`. Up to 100
messages, oldest first; `olderCursor` brings the ones before them. Marks the
answers as read. `404 CONVERSATION_NOT_FOUND` for anyone else's.

#### `POST /support/:id/messages` (auth)
Body: `{ text, sendOnceId, imageUrl? }`. Answers as opening one does. Writing in
a solved conversation opens it again.

An answer sends the notification `OPEN_SUPPORT` with `route: "/support/:id"`. Its
text never quotes the message.

---

## Support desk — `/support-desk`  *(admin portal)*

For people with the support right, signed in to the admin portal, and for admins
whose role holds `support.desk` (Support Admin, Super Admin and full admins). An
access token from the app answers `403 SUPPORT_RIGHT_REQUIRED`. Nobody sees a
conversation they wrote themselves.

New conversations go to the person on now with the fewest unanswered ones. With
nobody on, they wait and are given out when a shift starts. When someone's time
on ends, what they have not answered goes back to the queue; what they are
answering stays with them until they hand it over.

- `GET /support-desk/me`: `{ userId, counts: { mine, waiting }, agent }`. `counts`
  are unanswered ones. `agent` is the caller as in `people` below, or `null` for
  an admin without the support right.
- `PUT /support-desk/me/on` `{ on }`: "I am on now" or "I am off now". Off lasts
  until the shift being left is over, on for 12 hours outside a shift, and both
  give way to the timetable after that. `409 NOT_A_SUPPORT_PERSON` for an admin
  without the support right.
- `GET /support-desk/people`: `{ people: [{ user, active, on, byHand, onUntil,
  nextOnAt, unanswered, shifts: [{ id, day, startMinute, endMinute }], givenAt,
  givenBy }] }`. `day` 0 is Sunday; minutes are Ghana time; a shift that ends at
  or before its start ends the next day.
- `GET /support-desk/conversations?view=mine|waiting|all|solved&q=&cursor=`:
  `waiting` has the longest wait first, the others the newest message first. `q`
  is a reference, a name or an Azaman ID.
- `GET /support-desk/conversations/:id?cursor=`: with `person` (public details),
  `link`, and messages `{ id, from: PERSON|SUPPORT|NOTE, text, imageUrl,
  createdAt, author, seenByPerson }`. Marks what was shown as seen by support.
- `POST …/:id/replies` `{ text, sendOnceId, status?: WAITING|SOLVED }`: answers
  and takes a conversation nobody has. It stays `OPEN` when the person wrote
  something not yet read.
- `POST …/:id/notes` `{ text, sendOnceId }`: for staff only.
- `POST …/:id/hand-over` `{ toUserId }`: to oneself or anyone with the right.
- `PATCH …/:id/status` `{ status: OPEN|WAITING|SOLVED }`: `409 NEW_MESSAGE` when
  the person wrote something not yet read; `409 NOT_ANSWERED` for `WAITING`
  before any answer.

Answering and changing the status answer `409 HELD_BY_ANOTHER` when someone else
has the conversation. Handing over and status changes are in the audit log.

---

## Personal P2P chat — Socket.io

The `/friends/chat/*` REST routes have a real-time companion via the
existing Socket.io infrastructure. See the **Real-time events** section
below — `friend_request_received`, `friend_request_accepted`,
`new_personal_message`, `peer_transfer_received`, `peer_transfer_completed`,
`peer_transfer_declined` are all emitted to `user_<id>` rooms.

---

## Savings — `/savings`

> Goal-based locked / unlocked savings. All amounts on the wire are GHS;
> the controller converts to USDC at `liveUsdToGhs` for the actual ledger
> mutation. `availableBalance` is the source/sink (deposit drains,
> withdraw refills). Each mutation writes a matching
> `TransactionHistory(INTERNAL_TRANSFER)` row so the Double-Check audit
> stays consistent.

### `GET /savings/overview` (auth, read-only)
Dashboard summary across all goals: total saved (GHS + USDC),
target sum, overall progress %, active/completed/total goal counts,
best ever streak, current best active streak, total deposits all-time,
upcoming dues (next 7 days), and the full goals list.

### `GET /savings/goals` (auth, read-only)
List all of the caller's goals with `_count.deposits` aggregate.

### `GET /savings/goals/:id` (auth, read-only)
Single goal with `deposits` (last 50) + derived `progressPercent`,
`daysRemaining`, `isMatured`, `canWithdrawFree`.

### `POST /savings/goals` (auth + ban guard)
Body: `{ name?, targetAmountGhs, frequencyAmount, frequency?, endDate?, isLocked? }`.
`frequency ∈ {DAILY, WEEKLY, BIWEEKLY, MONTHLY}` (default `WEEKLY`).
`isLocked` defaults `true` (penalty applies on early withdrawal).
Refuses if the user already has 5 active goals (`400`), if
`frequencyAmount > targetAmountGhs`, or if either amount is non-positive.

### `POST /savings/goals/:id/deposit` (auth + ban guard)
Body: `{ amountGhs, type? }`. Inside one transaction: debits
`availableBalance` by the USDC equivalent, credits the goal,
recomputes streak (+1 if on-time vs `nextDueDate`, else reset to 0;
`missedCount` increments on late), advances `nextDueDate`,
auto-completes the goal when the target is hit, writes the matching
`TransactionHistory(INTERNAL_TRANSFER, -amountUsdc, txHash =
SAVINGS_DEP_<depositId>)`, and on every 4th-streak milestone fires a
celebratory notification. Refuses if `availableBalance` is insufficient
(`400`). On success emits `balance_update` to the caller.

### `POST /savings/goals/:id/withdraw` (auth + ban guard)
Body: `{ amountGhs? }` (defaults to the full goal balance).

**Penalty model.** If `goal.isLocked === true` AND the goal is not yet
matured (`endDate` in the future or null), the controller applies
`goal.earlyWithdrawalPenalty` (default `0.02` = 2 %) on the withdrawn
amount. The penalty is routed to `SystemProfitFees` and recorded in
`AdminProfitLog (source = 'SAVINGS_FEE')`. The user receives the
**net** (post-penalty) USDC into `availableBalance` and a
`TransactionHistory(INTERNAL_TRANSFER, +netUsdc, txHash =
SAVINGS_WD_<goalId>_<ts>)`. Mature or unlocked goals: zero penalty.

Refuses if `withdrawAmount > currentAmountGhs` (`400`) or the goal is
`CANCELLED` (`400`).

### `PUT /savings/goals/:id/pause` (auth + ban guard)
`ACTIVE → PAUSED`. Stops reminder fires.

### `PUT /savings/goals/:id/resume` (auth + ban guard)
`PAUSED → ACTIVE`. Re-computes `nextDueDate` from "now + frequency".

---

## Users — `/users`

> Mounted at `/api/users`. Profile, balance REST fallback, dashboard
> aggregator, onboarding state, preferences, milestones, security log,
> account deletion.

### Profile

#### `GET /users/profile` (auth, read-only)
Full profile envelope including all V2 balance buckets, vendor stats,
loyalty tier, onboarding state, theme + shortcuts, KYC status, ban
status, and `_count` of (ads, tradesAsBuyer, tradesAsVendor,
sentFriendRequests, receivedFriendRequests, savingsGoals, unread
notifications). Derives `rating` (positive/(positive+negative) × 5),
`totalReviews`, `totalBalance` (`availableBalance + vendorUnallocatedBalance`),
`unreadNotifications`, `totalFriends`, `memberSince`.

#### `PUT /users/profile` (auth)
Body: `{ displayName?, bio?, phoneNumber?, country?, profilePictureUrl?, fcmToken? }`.
**Whitelist enforced** — only these six fields are mutable. Length caps:
`displayName ≤ 50`, `bio ≤ 200`, `phoneNumber ≤ 20`, `country ≤ 5`.
Returns the updated subset. Refuses with `400` if no valid fields are
provided, or for a `displayName` that could be mistaken for Azaman ("Names").

### Balance & dashboard

#### `GET /users/balance` (auth, read-only)
REST fallback for the WebSocket `balance_update` event. Returns the
full V2 balance buckets plus `totalBalance`, `currency: 'USDC'`,
`lastUpdated`. Used when the socket is unavailable.

#### `GET /users/dashboard` (auth, read-only)
**Single-call home-screen aggregator.** One round-trip returns:
- `user` summary (id, username, displayName, role, vendorLevel/Xp,
  loyaltyTier, loginStreak, kycStatus, onboardingCompleted, theme).
- `balances` envelope for the Hologram widget.
- `stats` (tradesCompleted, activeTrades count, currentStreak,
  unreadNotifications).
- `rates` from `GlobalSettings` (with safe fallback).
- `recentTransactions` (last 5).
- `activeSavings` (top 3 ACTIVE goals).

The frontend's `home_summary_service.dart` calls this in parallel with
`/oracle/rates`, `/trades/history`, `/wallet/history`,
`/friends/requests`, `/notifications/unread-count` for the full home
view.

### Onboarding

#### `GET /users/onboarding` (auth, read-only)
Returns `{ completed, currentStep, totalSteps: 3, steps: [...],
accountAge }`. The 3 fixed steps are: Welcome / Secure Account /
First Trade.

#### `PUT /users/onboarding` (auth)
Body: `{ step }` (number 0–3). Updates `onboardingStep`. When `step >= 3`
also sets `onboardingCompleted = true`.

#### `POST /users/onboarding/complete` (auth)
Forces `onboardingCompleted = true, onboardingStep = 3`.

### Preferences

#### `GET /users/preferences` (auth, read-only)
Returns `{ theme, shortcuts, preferences, availableThemes,
availableShortcuts }`. `availableThemes` is the canonical valid set
(`light, dark, cyberBlue, midnightPurple, mars, saturn, snow,
neonTokyo, deepOcean, volcanic, aurora`). `availableShortcuts` is the
16-id list (`deposit, withdraw, history, stats, p2p, savings, support,
ads, settings, security, kyc, friends, notifications, vendorPortal,
warRoom, wallet`).

#### `PUT /users/preferences/theme` (auth)
Body: `{ theme }`. Refuses if not in the canonical theme list (`400`).

#### `PUT /users/preferences/shortcuts` (auth)
Body: `{ shortcuts: [{ id, enabled, order }, ...] }`. Each `id` must be
in the canonical shortcut list. Sanitises with sensible defaults
(`enabled` defaults to `true`, `order` defaults to array index).

#### `PUT /users/preferences` (auth)
Body: `{ theme?, shortcuts?, preferences? }`. Batch update — only the
provided keys are touched. `preferences` is freeform JSON (e.g.
`{ hapticFeedback, soundEffects, animationIntensity, currencyDisplay,
language, biometricLock, showBalances, compactMode }`). It is merged into
what is stored: a key that is not sent keeps its value. Over 20,000
characters in all is `400 TOO_LARGE`.

Two of its keys, `pushNotifications` and `chatNotifications`, are the older
Settings page's view of the notification choices below. They are read from and
saved to the same answer.

#### `GET /users/me/notification-choices` (auth, read-only)
What the person wants a push for, and their quiet hours.

```json
{ "success": true, "data": {
  "pushEnabled": true,
  "kinds": { "messages": true, "friends": true, "orders": true,
             "payments": true, "work": true, "news": true },
  "alwaysOn": ["security"],
  "quietHours": { "enabled": false, "start": "22:00", "end": "07:00",
    "timeZone": "Africa/Accra",
    "allow": { "messages": false, "friends": false, "orders": false,
               "payments": false, "work": false, "news": false } } } }
```

- `messages`: chats and group chats. `friends`: friend requests, groups and
  stories. `orders`: orders, stays, rides and tables. `payments`: payments,
  receipts, bills, savings, susu and trades. `work`: staff notices, such as a
  dish waiting for the waiter. `news`: news and offers.
- A choice holds back the push only. The notice is still stored and still in
  `GET /notifications`, and an open app still gets its live event.
- `security` (the account, and decisions about it) is always pushed, even with
  `pushEnabled` false and inside quiet hours. A phone that has not allowed
  notifications still shows none.
- Quiet hours are read in `timeZone` and may pass midnight; `end` is the first
  minute that is no longer quiet. `allow` names kinds that may still come
  through. An order that is ready or out for delivery, a trip that is moving or
  has changed, a held seat and a call to a waiter are never held back by quiet
  hours, only by their own switch.

#### `PUT /users/me/notification-choices` (auth)
Body: any part of the object above, for example
`{ "kinds": { "news": false } }` or
`{ "quietHours": { "enabled": true, "timeZone": "Europe/London" } }`.
What is not sent keeps its value. The app sends the phone's IANA time zone
whenever quiet hours are saved. The answer is the whole object as saved.
Refused with `400`: `INVALID_VALUE` (an unknown kind, a time that is not
`HH:MM`, a start equal to the end, an unknown time zone, a value of the wrong
type), `ALWAYS_ON`
(`security`), `NOTHING_TO_UPDATE`.

#### `GET` and `PUT /users/me/notification-preferences` (auth)
The older notification page's view of the same answer: `{ data: { pushEnabled,
inAppEnabled, emailEnabled, quietHoursEnabled, quietStart, quietEnd,
categories, bypassQuiet } }`. `chat` is `messages`, `social` is `friends`,
`money` is `payments`, `vendor` is `orders`, `system` is `news`; `security` and
`admin` are always true. Kept for apps already installed. New apps use
`notification-choices`.

### Milestones & security log

#### `GET /users/me/milestones` (auth, read-only)
Tier progress envelope: `{ currentVolume, targetVolume: 100000,
tierName, tradesCompleted, completionRate, nextTier, tradesNeeded }`.
Tier ladder: `STANDARD → GOLD (50 trades) → PLATINUM (200 trades)`.
`currentVolume` is sourced from the latest `LeaderboardRecord` row.

#### `GET /users/me/security-logs?page=1&limit=20` (auth, read-only)
Paginated `SECURITY_ACCOUNT`-category notifications (login events,
password changes, 2FA toggles, etc.). Returns `{ logs, total, page,
limit }`.

### Account management

#### `POST /users/delete` (auth)
Body: `{ textReason, audioFileUrl? }`. Soft-delete: writes an
`AccountFeedback` row, then sets `isDeleted = true`, blanks the user's
PII (email, googleId, appleId, profilePictureUrl), and renames the
username to `DeletedUser_<8-hex>`. The row is retained for ledger /
trade-history integrity.

---

## Security — `/security`

> 2FA (TOTP), 6-digit PIN, change-password. Mounted at `/api/security`.

### `POST /security/2fa/setup` (auth)
Generates a fresh TOTP secret via `speakeasy` and returns
`{ secret, qrCodeDataURL }` (a `data:image/png;base64,...` data URL of
the QR for Google Authenticator / Authy). The secret is persisted to
`User.twoFactorSecret` but **not yet activated** — the user must
verify the first code via `/2fa/verify` to flip
`isTwoFactorEnabled = true`. Refuses if 2FA is already enabled (`400`).

### `POST /security/2fa/verify` (auth)
Body: `{ token }` (6-digit TOTP code). Verifies with `speakeasy.totp.verify`
(`window: 1`, ±30 s). On success sets `isTwoFactorEnabled = true`.
`400` on missing token or invalid code, `400` if no secret is set.

Send `withBackupCodes: true` to also get `backupCodes`, ten codes to show once,
when this turns the authenticator on. `backupCodes: null` means they could not
be made: the authenticator is on, and a set can be made with the route below.
Leave it out and none are made. `POST /admin/2fa/verify` does the same.

### `GET /security/2fa/backup-codes` (auth)
`{ authenticatorOn, left, total, madeAt }`. Never the codes.

### `POST /security/2fa/backup-codes` (auth)
Body: `{ token }`, a fresh code from the authenticator (a backup code is not
accepted). `201 { backupCodes: [ten codes] }`; the older set stops working.
`409 AUTHENTICATOR_OFF`, `400` for a wrong code, `409 TOTP_REPLAYED` for a used
one. Five wrong codes lock the account for 15 minutes (`423 ACCOUNT_LOCKED`).

Backup codes stand in for the authenticator at sign-in only. Money steps,
turning the authenticator off, app unlock and account deletion refuse them.

### Forgotten passwords (no sign-in needed)
`place` is `app` (default), `business` or `admin`: whose address the link opens.

- `GET /auth/password-reset/options?place=` answers
  `{ email, text, support }`: what this server can really send now. When both
  are false, show the `support` address and nothing else.
- `POST /auth/password-reset`: `{ channel: 'email', email, place }` or
  `{ channel: 'text', phoneNumber, place }`. Always `202` with the same words,
  whether or not there is an account; for a text also `{ requestId, codeLength }`.
  `503 RESET_CHANNEL_UNAVAILABLE` when that channel cannot be used.
- `POST /auth/password-reset/confirm`: `{ token, newPassword }` from the link
  (`<place>/reset-password#<token>`), or `{ requestId, code, newPassword }` from
  the text. `403 RESET_TOTP_REQUIRED`: send the same again with `totpToken`, an
  authenticator code or a backup code; `403 RESET_TOTP_DENIED` when it is wrong.
  `400 RESET_INVALID` for anything wrong, used or too old, `400 PASSWORD_INVALID`.
  On success every session has ended and the person signs in.

A link works for 30 minutes, a code for 10, each once and for at most five
tries. One account is sent at most one of each in a minute, five in an hour and
ten in a day; beyond that nothing is sent and the answer stays the same.

A sign-in or refresh that crosses a reset answers `401 SIGN_IN_AGAIN` or
`401 REFRESH_INVALID`.

### Forgotten PIN
Two ways, neither of them a text:

- By email, signed in or not. `POST /auth/pin-reset`: `{ email }`. Always `202`
  with the same words, whether or not there is an account.
  `503 RESET_CHANNEL_UNAVAILABLE` when this server cannot send email.
  `POST /auth/pin-reset/confirm`: `{ token, newPin }` from the link
  (`<app>/reset-pin#<token>`); `403 RESET_TOTP_REQUIRED`: send the same again with
  `totpToken`, an authenticator or backup code; `403 RESET_TOTP_DENIED`;
  `400 RESET_INVALID` for anything wrong, used or too old. A link works once, for
  15 minutes, and stops working when any new PIN is set.
- At once, signed in. `POST /security/pin/reset`: `{ provider: 'google'|'apple',
  idToken, newPin, totpToken? }`, with a Firebase ID token from a sign-in of the
  last five minutes to the Google or Apple account linked here. `401
  REAUTH_REQUIRED|REAUTH_FAILED|REAUTH_STALE`, `503 REAUTH_UNAVAILABLE`, `403
  RESET_TOTP_REQUIRED|RESET_TOTP_DENIED`, `429 TOTP_LOCKED`.

`GET /auth/pin-reset/options` answers `{ email, google, apple, support }`: what
this server can do now. `GET /security/app-unlock/capabilities` answers the same
for the account signed in, as `forgotPin: { email, google, apple }`.

A reset ends the lockout of wrong PINs, keeps every session, and the person is
told.

### Signing in with the PIN
**A known phone.** Send `rememberDevice: true` with `/auth/login`, `/auth/register`,
`/auth/sso` or `/security/app-unlock/pin/verify`, and `device` with the credential
the phone already holds, if any. The answer has `deviceToken` (in `data` for the
last one) only when there is a new one to keep: keep it in secure storage, never
anywhere else. None is given to an account that can reach the admin portal, the
support desk or a business; those always sign in in full.

- `POST /auth/pin-signin`: `{ device, pin }`. Answers as `/auth/login`. `401
  DEVICE_NOT_TRUSTED`: throw the credential away and sign in another way. `401
  PIN_INVALID` with `attemptsLeft`, `429 PIN_LOCKED`, `409 PIN_NOT_CONFIGURED`,
  `403 FULL_SIGN_IN_REQUIRED`. Wrong PINs share the budget of unlocking the app
  (five in 15 minutes); ten in a row on one phone end its trust.
- `POST /auth/pin-signin/forget`: `{ device }`. Always `200`.

A phone stops being known when it is forgotten in the list of devices, when its
session is signed out from there, alone, with the others or everywhere, and when
the password changes in any way. An ordinary sign-out keeps it.

**A new phone.** `POST /auth/new-phone`: `{ email, pin }`. Always `202` with
`{ requestId, codeLength, minutes }` and the same words, whether or not there is
an account and whether or not the PIN is right; `503 EMAIL_UNAVAILABLE` when this
server cannot send email. The email has a code, and a link
(`<app>/approve-phone#<code>`) that carries it. `POST /auth/new-phone/confirm`:
`{ requestId, code, totpToken? }` answers as `/auth/login`, with a `deviceToken`.
The code is worth nothing without the `requestId`, which only the phone that asked
has. `400 APPROVAL_INVALID`, `403 SSO_TOTP_REQUIRED|SSO_TOTP_DENIED`.

`POST /security/devices/:id/forget` (auth): one of `knownDevices` from
`GET /security/sessions`. `404` when it is not the caller's.

### `POST /security/2fa/disable` (auth)
Body: `{ token }`. Requires a valid current TOTP code to disable —
prevents a passive attacker with a session cookie from silently
turning 2FA off. Clears `twoFactorSecret` and sets
`isTwoFactorEnabled = false`.

### `POST /security/pin/set` (auth)
Body: `{ pin, currentPin? }`. Four digits; `currentPin` is required when there is
one already. `400 PIN_TOO_EASY` with the reason in `message` for a new PIN that is
one digit repeated, a run, a pair repeated or a year (19xx, 20xx). PINs set before
this rule keep working. Stored as a `bcrypt(pin, 10)` hash in `User.pinHash`. The
person is told by notification.

### `POST /security/pin/verify` (auth)
Body: `{ pin }`. Returns `{ verified: boolean }` based on
`bcrypt.compare`. `400` if no PIN has been set.

### `POST /security/change-password` (auth)
Body: `{ currentPassword, newPassword }`. Verifies current via
`bcrypt.compare` then writes `bcrypt.hash(newPassword, 12)`.

**Refusals.**
- `400` if either field missing or not a string.
- `400` if `newPassword.length < 8`.
- `400` if `newPassword === currentPassword`.
- `400` for SSO-only accounts (`password === ''`) — directs the user to
  set a password first.
- `401` if `currentPassword` does not match.
- `404` for stale tokens.

On success writes a best-effort
`Notification(category = SECURITY_ACCOUNT, title = 'Password changed')`
audit row (failure is logged but does not fail the password change).
The audit row surfaces in **Account Activity** via
`GET /users/me/security-logs`.

### Signed-in devices

An access token carries `sid`, the handle of the device it was issued to (a
hash of its refresh token, never the token). That is how the server knows which
device is asking; clients send nothing extra. A handle changes when its device
refreshes, so load the list when it is shown and do not store handles.

#### `GET /security/sessions` (auth)
```json
{ "success": true, "count": 2, "currentKnown": true,
  "sessions": [{ "id": "<handle>", "device": "Chrome on Windows", "userAgent": "...",
                 "ipAddress": "...", "ip": "...", "createdAt": "...", "expiresAt": "...",
                 "isCurrent": true }] }
```
- `createdAt` is when the device last renewed its sign-in, which it does about
  every 15 minutes while in use. Show it as "last active", not "signed in on".
- `currentKnown: false` means no row could be marked: the access token is older
  than this feature. Refresh once and load the list again.
- `device` is a guess from the user agent. The app's own agent names no phone
  type today, so an Android phone is listed as "iOS App".
- `userAgent` and `ipAddress` can be `null`: show "—".

#### `POST /security/sessions/revoke-others` (auth)
"Sign out everywhere else." No body. Ends every other device at once (refresh
tokens, access tokens and live connections) and keeps the one asking.
```json
{ "success": true, "revokedCount": 2, "accessToken": "...", "token": "..." }
```
- Store `accessToken` in place of the old one, which has stopped working. The
  refresh token does not change. A client that ignores the new token gets
  `401 TOKEN_STALE` on its next request and refreshes as usual.
- `409 DEVICE_UNKNOWN`: this device could not be recognised and **nothing was
  signed out**. Refresh and try once more.

#### `POST /security/sessions/:id/revoke` (auth)
Signs out one device by its handle, at once. The person's other devices get
`401 TOKEN_STALE` once and refresh. `404` when the handle is no longer in the
list: the device refreshed or was signed out meanwhile, so load the list again.

#### `POST /security/sessions/revoke-all` (auth)
Signs out every device, this one included.

### Download my data

#### `GET /security/data-export/file` (auth)
The whole of a person's data as one JSON file, sent as it is read:
`Content-Disposition: attachment; filename="azaman-data-YYYY-MM-DD.json"`,
no `Content-Length`. At most 3 requests a minute. Save it to a file; do not hold
it in memory.

- **The file is whole only if it ends with `"complete": true`.** If a read
  fails part of the way, the connection is broken: treat that as a failed
  download, delete what arrived and offer to try again.
- It opens with `exportedAt`, `notIncluded` (plain sentences on what is not in
  it and where to find it) and `account`. Every other key is a list, `[]` when
  there is nothing: messages, orders, bookings, bills, payments, savings, Susu,
  devices, settings and the rest. `services/dataExport/dataPlan.js` is the full
  table of lists and columns. A list has no limit and is not in date order; rows
  carry their own dates.
- Other people appear by username only. Two-sided chats hold both sides; of a
  group only what this person wrote. Deleted and disappeared messages are not
  in it.
- The owner gets a `SECURITY_ACCOUNT` notification once the file was sent.
- `429 EXPORT_RUNNING`: a file for this person is already being sent.
- `404` and `500` are ordinary JSON answers and come before any of the file.

#### `GET /security/data-export?limit=` (auth)
The summary older apps read: at most 500 rows of each list (100 by default),
without messages, orders or bookings. A trade shows only this person's own
payment details, and a transaction no longer carries `payerMsisdn`,
`initiatedByUserId` or `metadata`.

---

## KYC — `/kyc`

> Mounted at `/api/kyc`. Image-based legal-identity submission +
> status check. Admin approval lives at `POST /admin/kyc/approve` (see
> the Admin section).

### `GET /kyc/status` (auth, read-only)
Returns `{ kyc: { kycStatus, legalName } }`. `kycStatus ∈ {UNVERIFIED,
PENDING, VERIFIED, REJECTED}`.

Limit-based KYC (14 Dec 2026) adds, to the same `kyc` object, the cedi
limit state of the account. All are decimal strings, or `null` when not
known (never `0` for unknown):
`limitApplies` (`true` for UNVERIFIED and PENDING; `false` for VERIFIED
and REJECTED; `null` unknown), `limit` (rolling 30-day cap), `used`
(paid in the last 30 days, from the server journal), `remaining` (the
most that can be paid now: the smaller of the per-payment cap and what is
left of the 30 days), `perTransactionLimit`, `limitWindowDays` (30),
`limitCurrency` (`GHS`).

**Who may do what.** A VERIFIED account (and an ADMIN) is never limited.
An UNVERIFIED or PENDING account may pay and deposit in CEDIS inside two
admin-set caps (money settings `kycUnverifiedPerTransactionGhs`, default
`200.00`, and `kycUnverifiedRolling30DayGhs`, default `1000.00`); payments
and deposits are totalled separately. Over a cap the request is refused
`403` with `code: "KYC_LIMIT_EXCEEDED"` and `reason`
(`PER_TRANSACTION` | `ROLLING_30_DAY`), `cap`, `used`, `remaining`,
`perTransactionLimit`, `rolling30DayLimit`, `windowDays`, `currency`,
`kycStatus`, `requiredFor` and `kycUrl` (an app link hint). Still
VERIFIED-only, exactly as before: withdrawals and payouts, P2P, trades,
susu, every USDC payment, and the seller flows. REJECTED stays refused
(`KYC_REJECTED`).

### `POST /kyc/submit` (auth, multipart)
Form: `legalName`, `idType`, `idNumber`, plus up to 2 image files
under the `idImages` key (front + optional back). Files pass through
the shared `uploadMiddleware` (`jpeg/jpg/png` ≤ 5 MB, count cap = 2).

Persists the legal info + image paths to `User.{legalName, idType,
idNumber, idImageFront, idImageBack}` and locks `kycStatus = 'PENDING'`.
The admin approval queue picks it up via `GET /admin/kyc/pending`.
Returns `400` on missing files or upload-middleware failure.

---

## Vendor — `/vendor`

> Vendor stats, gamification, achievements, leaderboard. Mounted at
> `/api/vendor`. Soft vendor check — non-vendor callers see their data
> too (mostly zeros), so the floating "For Vendor" tab can show a
> teaser without forcing a role flip.

### `GET /vendor/stats` (auth, read-only)
Full gamified vendor profile:

- `profile`: id, username, role, kycStatus, memberSince, daysSinceCreation.
- `gamification`: xp, level, levelProgress (`{ currentLevelXp,
  nextLevel, xpToNext, progress }`), streak (`current, longest,
  lastTradeDate, isActiveToday`).
- `achievements`: earned count, total, completionPercent.
- `trading`: tradesCompleted, completionRate, totalVolumeUsdc,
  totalProfitUsdc, avgTradeSize.
- `reputation`: score (0–100, default 100 for zero reviews),
  positive/negative/total reviews.
- `ads`: total, active, recentInteractions (views / tradeClicks /
  closeAways over the last 30 days, served by `AdInteraction` index).

### `GET /vendor/stats/quick` (auth, read-only)
Lightweight teaser — used by the floating pull-tab. Returns level, xp,
levelProgress, nextLevel, xpToNext, current streak, isActiveToday,
tradesCompleted, totalProfit, activeTrades count, isVendor boolean,
and the most recently unlocked `lastAchievement` (name, tier, icon,
unlockedAt).

### `GET /vendor/achievements` (auth, read-only)
Every achievement definition with status:

- `summary`: total, unlocked, locked, totalXpFromAchievements.
- `achievements[]`: each row has `{ id, name, description, iconName,
  tier, xpReward, unlocked, unlockedAt, progressHint }`.
  `progressHint` is a human string for locked rows
  (e.g., `"$420.00/$1,000 volume"`, `"3/5 day streak"`).
- `categorized`: pre-bucketed by `tradeMilestones / volumeMilestones /
  reputation / streaks / special` for FE rendering.
- `recentlyUnlocked`: last 5 unlocks.

### `GET /vendor/leaderboard?metric=xp&limit=20` (auth, read-only)
`metric ∈ {xp, volume, trades, profit, streak}` (default `xp`).
`limit` capped at 50. Returns the top vendors with `{ rank, id,
username, level, xp, tradesCompleted, totalVolume, totalProfit, streak,
longestStreak, completionRate, kycVerified, isYou }` and the caller's
own `myRank` even if outside the top N (computed via a count-above
query).

### `POST /vendor/xp/review` (auth)
Body: `{ vendorId, isPositive }`. **Internal helper** — called from
`POST /trades/review` after a review is committed. Awards
`XP_REWARDS.POSITIVE_REVIEW` or `XP_REWARDS.NEGATIVE_REVIEW`,
re-checks every achievement against the post-review snapshot, and
returns `{ xpChange, ...xpResult, newAchievements }`.

---

## AI & Smart Queue — `/ai`

> Mounted at `/api/ai`. Houses the AI feature catalogue, the CFO
> trigger (admin-only), and the **Smart Queue** — the FIFO that
> activates when an ad hits its `maxConcurrentTrades` ceiling.

### `GET /ai/capabilities` (admin)
Returns the catalogue of available AI features (`operational-cfo`,
`dispute-assistant`, `smart-matchmaking`, `smart-queue`). Each entry
has `{ id, name, description, status, icon, endpoint }`. The FE admin
panel renders this directly.

### `POST /ai/cfo/analyze` (admin)
Triggers the **Operational CFO** background worker on demand
(`workers/cfoWorker.js → analyzeExpenses`). Returns the analysis JSON.
Used to refresh the AI dashboard outside the worker's normal cadence.

### `POST /ai/queue/initiate` (auth)
Body: `{ adId, amountCrypto, amountFiat, paymentMethod }`. **Wraps**
`POST /trades/initiate`. If the target ad already has
`activeTrades >= ad.maxConcurrentTrades`, the request is *not* converted
to a trade — instead a `TradeQueue(WAITING)` row is created, the
`queue_joined` socket event is emitted to `user_<id>`, and a
`200 { queued: true, queuePosition, queueId }` is returned. If the
caller already has a `WAITING` entry on this ad, that row is returned
verbatim (idempotent). If the ad has capacity, the request is
forwarded transparently to `tradeController.initiateTrade` and the
normal `Trade` flow runs.

### `GET /ai/queue/status?adId=<id>` (auth, read-only)
Lists the caller's `WAITING` queue entries (optionally filtered to one
ad). Each entry is enriched with the live `position` (computed by
counting earlier-`joinedAt` waiters on the same ad).

### `PUT /ai/queue/:queueId/leave` (auth)
Cancels a `WAITING` queue entry (`status = CANCELLED`). Refuses on
non-WAITING entries (`400`) and on entries the caller doesn't own
(`403`).

### `POST /ai/queue/process/:adId` (admin)
Manual trigger of `processNextInQueue(adId)`. Promotes the head of
the FIFO from `WAITING → PROCESSED`, emits `queue_update` with the
locked-in `liveUsdToGhs` rate, and writes a `GENERAL` notification
inviting the buyer to open the ad. Normally the worker calls this
automatically when a trade slot opens up; this admin endpoint is for
manual recovery.

---

## Oracle — `/oracle`  *(public)*

> Live USD/GHS exchange-rate feed. **No authentication required** —
> rates are public information. The frontend's `home_summary_service`
> and `TradeProvider.fetchYellowCardRate` consume these.

### `GET /oracle/yellowcard-rate` (public)
Returns the current USD→GHS rate from `GlobalSettings` (id=1).
Response shape:

```
{
  "success":      true,
  "rate":         15.20,
  "retailRate":   15.50,
  "corporateRate": 14.85,
  "source":       "KOTANI_PAY",
  "lastSync":     "2026-05-25T..."
}
```

`source ∈ {KOTANI_PAY, MANUAL_OVERRIDE, MOCK, UNAVAILABLE, UNKNOWN}`.
When `GlobalSettings` is missing the controller responds with `{ rate: 0,
source: 'UNAVAILABLE', lastSync: null }` (still `200` so the FE can
gracefully degrade rather than retry-loop).

### `GET /oracle/rates` (public)
Convenience endpoint — every rate field in one call:

```
{
  "success": true,
  "data": {
    "liveUsdToGhs":      15.20,
    "liveRetailRate":    15.50,
    "liveCorporateRate": 14.85,
    "bankMargin":         3.0,
    "thirdPartyMargin":   2.0,
    "rateSource":        "KOTANI_PAY",
    "lastSync":          "2026-05-25T..."
  }
}
```

The FE home dashboard's sparkline reads `liveUsdToGhs` from this
endpoint and appends each observation to a 24-sample in-memory rolling
window.

---

## Trade accounts & payout destinations — `/trade-accounts`, `/payout-destinations`

### `POST /trade-accounts/` (auth + ban guard, multipart)
Form: `methodType`, `accountDetails` (JSON), `verificationScreenshot`
(image). Persists with `adminVerificationStatus = PENDING`.

### `GET /trade-accounts/approved` (auth, read-only)
Approved accounts only.

### `POST /payout-destinations/` (auth + ban guard)
Body: `{ nickname, destinationType, destinationAddress, isExternalCrypto? }`.

### `GET /payout-destinations/` (auth, read-only)

---

## Admin — `/admin`, `/admin/chat`, `/war-room`

### `GET /admin/stats` (admin)
Platform-wide stats summary.

### `GET /admin/disputes` (admin)
### `GET /admin/trades/live` (admin)

### `POST /admin/disputes/force-release` (admin)
### `POST /admin/disputes/force-cancel` (admin)
### `POST /admin/chat/inject` (admin)

### `GET /admin/kyc/pending` (admin)
### `POST /admin/kyc/approve` (admin)
### `POST /admin/kyc/reject` (admin)

### `GET /admin/reports?status=&cursor=` (admin, `messages.view`)
Reports of people and content, newest first, 50 a page: `{ success, reports,
nextCursor }`. `status` is `OPEN`, `REVIEWING`, `ACTIONED` or `DISMISSED`; leave
it out for all. Each report has `targetType`, `targetId`, `reason`, `details`,
`snapshot` (what was reported, as it was), `status`, `note`, `reviewedAt`,
`createdAt`, `updatedAt`, and `reporter`, `targetUser` and `reviewedBy` (null
when unknown or erased). A report can hold a private message, so each read is
written to the audit log.

### `PATCH /admin/reports/:id` (admin, `users.ban`)
Body: `{ status, note? }`, note at most 1000 characters; leave it out to keep
the one there. The change and its audit row are saved together. `409
REPORT_CHANGED` when someone else changed it first, or when reopening a report
whose reporter has a newer unfinished one. It only records the decision; use
`/act` below to hide the thing. Each report in the list also has `hidden`: `null`,
or `{ id, reason, hiddenAt, hiddenBy }` while the thing is hidden.

### `GET /admin/reports/:id` (admin, `messages.view`)
`{ success, report, history: { sameThing, aboutPerson, actedOn, hides } }`: how
often this thing and this person were reported, how many of those led to
something, and the last ten hidings. Opening one is written to the audit log.

### `POST /admin/reports/:id/act` (admin, `users.ban`; a business also `business.manage`)
Body: `{ action, reason, ban? }`. `action` is `HIDE`, `HIDE_AND_WARN` or
`HIDE_AND_BAN` (then `ban`: `BAN_24H`, `BAN_1W` or `BAN_INDEF`). `reason` is
required, at most 500 characters, and **the person reads it**. Hides the thing
everywhere, finishes every unfinished report of it, and tells the person how to
answer. Nothing is deleted. `{ success, hideId, finished, banStatus?, banUntil? }`.
A product cannot be put back on sale by its shop (`409 HIDDEN_BY_AZAMAN`), a
hidden review does not count in the rating, a hidden business is suspended, and a
person or a group loses its picture and words. `409`: `CONTENT_GONE`,
`ALREADY_HIDDEN`, `NOTHING_TO_HIDE`, `NOBODY_TO_BAN`, `CANNOT_BAN_ADMIN`,
`REPORT_CHANGED`.

### `POST /admin/hidden/:hideId/put-back` (admin, `users.ban`; a business also `business.manage`)
Body: `{ reason }`. Undoes the hiding and tells the person. `{ success, hideId,
back }`. `409 CONTENT_GONE` when there is nothing left to put back (the story's
day is over, the writer deleted the message), `409 ALREADY_BACK`. A ban given
with it stays.

### `/admin/rbac`: administrators, each with one job
`GET /roles` gives `{ roles: { <ROLE>: { name, job, can: [], cannot: [], permissions, description } } }`;
`job`, `can` and `cannot` are the words to show. `GET /admins` (Super Admin) lists
`{ id, azamanId, username, displayName, email, profilePictureUrl, twoStepOn, banStatus, effectiveRole,
legacyFullAdmin, assignment: { role, assignedBy, assignedByName, assignedAt } | null }`; its `403` carries
`teamHasLeader`. `legacyFullAdmin` means every right and no job.

Three changes, each by a Super Admin, each with `totpToken` or `password` and a
`reason`, each kept in the audit log. Joining and leaving end the person's
sessions:
- `POST /admins` `{ userId, role, reason }` makes somebody an administrator with
  exactly that job: `201 { admin: { id, username, effectiveRole, job } }`.
  `409 ALREADY_ADMIN`, `400 REASON_NEEDED`, `409 PASSWORD_NOT_SET` for somebody
  who signs in with Google and has neither a password nor two-step sign-in.
- `POST /admins/:id/role` `{ role, reason }`; `POST /admins/:id/deprovision` `{ reason }`.

`POST /admin/users/:id/role` answers `409 USE_AZAMAN_TEAM` for making or removing
an administrator once there is a Super Admin.

### `GET /admin/audit-log/search?q=&from=&to=&by=&about=&page=` (admin, `audit.view`)
Both audit logs as one, newest first, 50 a page:
`{ rows: [{ id, log, action, actorId, actorName, targetType, targetId, details, createdAt }], more }`.
`log` is `ACTS` or `SETTINGS`. Every word of `q` must be somewhere in the row;
`from` and `to` are days, both included; `by` and `about` are account numbers.

### `GET /admin/outside-payments/problems?page=` (admin, `disputes.view`)
Payments a customer says they made and the business says did not come or came
short, the longest wait first: `{ problems: [{ kind, billId, reference, settled,
amountGhs, receivedGhs, method, proofs, proofHasPicture, sentAt, answer: { reason,
note, at }, openForHours, business, customer }], more }`. `settled` is true when the
bill was paid another way or closed since. `GET /admin/outside-payments/totals`
counts them under `problems`.

### `POST /admin/business-kyb/:bizId/approve` and `/reject`
Approving a business that sent no papers needs a `reason` of at least ten
characters (`400 REASON_NEEDED`). `reject` `{ reason }` also takes a verification
back: the business is no longer verified, and `takenBack` is true.

### `GET /admin/businesses?q=&category=`
`q` also finds the owner by name or Azaman ID, and by email or phone number for a
role that may see contacts.

### `GET /admin/team` (admin, `users.role_change`)
The Azaman team: `{ success, members: [{ user, teamBadge, roles: [{ role, givenAt, givenBy }] }], admins: [{ user, teamBadge }] }`.
`user` is `{ id, azamanId, username, displayName, profilePictureUrl }`; `givenBy`
is `{ id, username, displayName }`, or `null` once that account is gone. A
person can hold several roles. `DEV` is the only one now, so skip a role you do
not know. `teamBadge` is what people see now: `null` while the account is
suspended or closed. `admins` have their badge from their account's role and are
members only if they were also given a team role.

### `GET /admin/team/refused-names?kind=&cursor=` (admin, `users.role_change`)
Names already in use that nobody could take now (see "Names that could be
mistaken for Azaman"). It only reads; what to do about one is for staff to
decide. `kind` is `PEOPLE` (the default), `BUSINESSES`, `GROUPS` (Susu groups
too), `SHARED_SAVINGS`, `DEALS`, `HIGHLIGHTS` or `LOYALTY`. Returns
`{ success, kind, names, checked, nextCursor }`. Each name is
`{ id, field, name, code, owner }`: `id` is the person's or thing's own, `field`
is `username`, `displayName`, `businessName`, `rideLiveryName`, `name` or
`title`, `code` is why, or `NAME_RESERVED` for a reserved username, and `owner` is
`{ id, azamanId, username, displayName }`, or `null` when unknown. Names that
staff own are left out, and so are closed accounts. `checked` is how many rows
this page read. A page can be empty with more to come: go on with
`cursor=nextCursor` until `nextCursor` is `null`. `400 INVALID_KIND` or
`INVALID_CURSOR`.

### `POST /admin/team/find` (admin, `users.role_change`)
Body: `{ email }` or `{ azamanId }`, one of them. Returns
`{ success, person, roles: ["DEV"] }`, the roles already held, and changes
nothing. An email typed at sign-up is not proof of who someone is, so show this
person before giving a role. `404 ACCOUNT_NOT_FOUND` when nobody has joined with
it, `400` for a bad body.

### `POST /admin/team/roles` (admin, `users.role_change`)
Body: `{ email }` or `{ azamanId }`, and `role: "DEV"`. Returns `201` with
`{ success, member, given: true }`, or `200` with `given: false` when the person
already holds it, which changes nothing. `400 INVALID_TEAM_ROLE` for any other
role, `404 ACCOUNT_NOT_FOUND` as above, `409 ACCOUNT_NOT_ACTIVE` for a suspended
account. Recorded in the audit log. `DEV` changes no permission.

### `DELETE /admin/team/:userId/roles/:role` (admin, `users.role_change`)
Returns `{ success, removed }`; `removed` is `false` when the person did not hold
the role. Recorded in the audit log when it was removed.

### `/admin/support-people` (admin, `users.role_change`)
Who may work at the support desk (`/support-desk`) and when. The right opens the
desk and nothing else, and changes no role. Every change is in the audit log;
repeating one changes and records nothing.
- `GET /admin/support-people`: `{ people }`, as `GET /support-desk/people`.
- `POST /admin/support-people/find` `{ email }` or `{ azamanId }`: `{ person,
  hasSupportRight }`. Show this person before giving the right.
- `POST /admin/support-people`, same body: `201` (or `200` when they already have
  it) with `{ person, given }`. `409 ACCOUNT_NOT_ACTIVE` for a suspended account.
- `DELETE /admin/support-people/:userId`: `{ removed }`. Their shifts go too, and
  their unsolved conversations go back to the queue.
- `POST /admin/support-people/:userId/shifts` `{ day, startMinute, endMinute }`:
  `{ person, added }`. `400 INVALID_SHIFT`; at most 50 shifts a person.
- `DELETE /admin/support-people/:userId/shifts/:shiftId`: `{ person, removed }`.

### `POST /war-room/corporate-purchase` (admin)
Body: `{ usdcAmount, fiatSentTotal, discountRate, actualMarketRate, screenshotUrl?, purchaseMethod? }`.
Atomic: writes `CorporatePurchaseLog`, credits `SystemMasterCrypto`.

### `POST /war-room/corporate-purchase/api` (admin) — *Phase B*
Body: `{ fiatGhs, recipientPhone?, recipientNetwork?, screenshotUrl?, gatewayReference? }`.
Atomically pulls the **live corporate (OTC) rate** from the Kotani Pay
gateway, computes `usdcAmount = fiatGhs / corporateRate`, writes a
`CorporatePurchaseLog` with `purchaseMethod = 'API'` and the gateway
provenance fields populated, and credits `SystemMasterCrypto`. The
`gatewayReference` column is `UNIQUE` — replays return `409 CORPORATE_REFERENCE_REPLAY`.

### `POST /war-room/liquidate-profits` (admin)
Body: `{ amountUsdc }`. Delegates to `finance.service.liquidateProfits`.

### `POST /war-room/cold-storage` (admin)
Body: `{ amountUsdc, direction (TO_COLD|TO_HOT), notes? }`. Audit-trail
record only — the on-chain movement is performed out-of-band on the
hardware wallet.

---

## Fuel board — `/api/business-os/fuel` (business in the `x-business-id` header)

What a station has and what it costs, as its own people said it. Only a FUEL
business has a board. Right: `fuel.board.manage`. Somebody who may work at some
stations only sees and changes those.

The word on stock and the price are two facts with two times. A word on stock
counts for `freshHours` (12). After that the state is `NOT_CONFIRMED`, for the
public and for the station.

- `GET /fuel/stations` answers `{ freshHours, grades: [{ id, label, unit }],
  everyStation, stations: [{ id, label, address, city, board: [{ grade, label,
  unit, state, isAvailable, saidAt, saidBy, priceGhs, pricedAt, pricedBy }] }] }`,
  the oldest word first. `grade` is `PETROL`, `PREMIUM`, `DIESEL` or `LPG`;
  `state` is `AVAILABLE`, `FINISHED` or `NOT_CONFIRMED`.
- `PUT /fuel/stations/:locationId/grades/:grade` with `{ isAvailable?, priceGhs? }`.
  A price alone changes only the price, and needs a line that is there already
  (400 `AVAILABLE_REQUIRED`). `priceGhs: null` takes the price away. A price
  over GHS 200 is refused (`PRICE_TOO_HIGH`).
- `DELETE` on the same address takes the fuel off the board.
- `POST /fuel/stations/:locationId/still-right` confirms the whole board.
- `PUT /fuel/grades/:grade/price` with `{ priceGhs }` sets one price at every
  station that sells this fuel. Needs the right for the whole business.

Public answers with locations of a business (`fuel` on each location, also in
the nearby search) carry the same lines without `isAvailable`, `saidBy` and
`pricedBy`. The key is there only for FUEL businesses.

---

## News of a shop — `/api/follows`

A shop may send news to the people who follow it: at most 3 in 7 days. It is a
stored notice (kind `news`) with a push, `data.type` `STORE_NEWS` and
`data.action` `OPEN_MARKETPLACE`.

- `PUT /follows/:businessProfileId/news` with `{ wanted }`: this follower wants
  the news of this shop, or not. Following itself does not change.
- `GET /follows/check/:businessProfileId` also returns `news`: `true`, `false`,
  or `null` for somebody who does not follow.

The shop's side is under `/api/business-os/marketing`:

- `POST /broadcast` with `{ message, title? }` answers `{ ok, sentTo }`. The same
  words again within ten minutes go out once and get the same answer.
- `GET /broadcast/history` answers `{ broadcasts, total, page, totalPages, perWeek,
  leftThisWeek, nextAt }`. `nextAt` is when the next one may go, or `null`.
- `GET /followers` answers `{ data: { total, wantNews, newThisMonth } }`.

---

## Business profile — `/business` (registration & offered categories)

### `POST /business/register` (auth)

Creates the caller's `BusinessProfile` (idempotent: returns the existing
profile with `alreadyRegistered: true` if one exists — no role flip).
A `businessName` that could be mistaken for Azaman is refused ("Names" above).

`offeredCategories` — **additional declared offerings** (Workstream D,
2026-10-21):

- **Type**: array of `BusinessCategory` enum names (the canonical enum —
  no invented taxonomy). **Constraints**: deduplicated (first declaration
  order kept), at most **8** entries.
- **Semantics**: ADDITIONAL offerings only — the entry must never repeat
  the profile's primary `category`, which stays in its own column and is
  the single authority for the primary classification.
- **Error behavior (400, whole request rejected, zero mutation)**:
  - non-array body → `offeredCategories must be an array of category names.`
  - unknown category value → `offeredCategories contains an unknown category: <value>` — invalid input is NEVER silently filtered out
  - more than 8 entries → `offeredCategories must contain at most 8 categories.`
  - primary-category duplicate → `offeredCategories must not repeat the primary category (<category>); it lists only ADDITIONAL offerings.`
- **Backward compatibility**: omitted / `null` → empty list, which is a
  VALID state (no additional offerings). Existing rows keep `[]`.

### `PATCH /business/profile` (auth, owner-only)

Accepts `offeredCategories` under the same constraints. Validation is
based on the **final intended profile**, not JSON key order: a request
that changes `category` AND `offeredCategories` together is validated
against the final primary category, so repeating the newly-chosen primary
category in the offerings list is rejected identically in either key
order. An explicit `[]` clears the offerings — a valid state.

Provisioning: the `BusinessProfile.offeredCategories` column
(`"BusinessCategory"[] NOT NULL DEFAULT ARRAY[]::"BusinessCategory"[]`)
is provisioned by `infra/install-business-offered-categories-overlay.js`
via `npm run release` and via the boot-time `infra/autoRelease.js` chain
(the real path on the Render Free plan), fail-closed on shape drift.

## Real-time events (Socket.io)

### Rooms
- `user_<id>`              — personal stream (notifications, balance pushes)
- `balance_room_<id>`      — granular balance updates (drives the Hologram)
- `trade_<id>`             — escrow chat + trade lifecycle
- `personal_<sha256>`      — V2 personal P2P chat hash
- `admin_ops_room`         — operational admin events (`admin_alert`, `escrow_*`, `vendor_application_new`, `approval_completed`, trade timer events); every verified admin joins it on `join_admin_spy`
- `admin_spy_room`         — admin spy-glass mirror: copies of trade and personal chat messages; joined on `join_admin_spy` only by an admin holding `messages.view`

### Server → client events
- `balance_update`         — `{ availableBalance, escrowLockedBalance, vendorUnallocatedBalance, disputeEscrowBalance, azmBalance }`
- `new_message`            — `{ id, sender, content, messageType, createdAt }` (V2 schema)
- `message_saved` / `message_delivered` — sender confirmations
- `trade_update`           — `{ status, ... }`
- `new_trade_request`      — vendor inbox
- `vendor_ping` / `ping_accepted`
- `queued`                 — Smart-Queue placement
- `new_notification`       — generic banner ping
- `deposit_success`        — `{ type, amount, txHash | reference, newBalance, timestamp }`
- `withdrawal_progress`    — fiat off-ramp progress for the Flutter `WithdrawalProgressSheet`, emitted to `user_<id>` from the Moolre settlement webhook. `{ reference, status, stage, label, pct, amountGhs?, providerTxId?, timestamp }` where `stage ∈ {PROCESSING, COMPLETED, FAILED}` (PENDING→pct 60, SUCCESS→pct 100, FAILED→pct 0). Polling fallback: `GET /withdraw/status/:reference`.
- `withdrawal_settled`     — terminal settlement from the reconciliation worker — `{ reference, status, amount, refunded? }`
- `admin_alert`            — `{ type, ... }` (DISPUTE, OVERPAYMENT_DISPUTE, LIQUIDITY_LOW, PROFIT_LIQUIDATION, ...)
- `group_messages_read`    — to `group_<groupId>` when a member's read mark moves forward: `{ groupId, readerUserId, upToMessageId, readAt }`
- `group_read_cursor_updated` — sent with it, the same change as `{ groupId, userId, lastMessageId, readAt }`
- `invoice_received`       — to the customer: there is an invoice to pay. `{ invoiceId, invoiceRef, businessName, currency, billTotalGhs, billTotalUsdc? }`; `billTotalUsdc` is null on a cedi invoice. Also sent after an undo.
- `invoice_paid`           — to the customer and the shop's owner. When the shop marked it: `{ invoiceId, invoiceRef, status, currency: "GHS", customerPaidGhs, paymentMethod, recordedByShop: true, ... }`. Read the invoice again rather than trusting the event.
- `invoice_payment_undone` — to both, when the shop takes the mark back.
- `account_restricted`     — fired when the strike threshold trips a ban

### Client → server events
- `join_user_room` / `join_balance_room` / `join_trade`
- `send_message`           — uses V2 `Conversation` lazily; persists to `Message`
- `mark_messages_read`     — for a group chat: `{ context: 'group', contextId: <groupId>, upToMessageId }`. Only an active member, and only a message of that group. An older or repeated message changes nothing and announces nothing.
- `group_mark_read`        — `{ groupId, lastMessageId }`, the same action under its other name
- `typing`
- `vendor_accept`          — vendor accepts a new trade request

> **Removed:** `vendor_release_crypto` socket event. All releases now go
> through `POST /p2p/complete`.

---

## Error codes (non-exhaustive)

| HTTP | `code`                  | When |
| --- | --- | --- |
| 401 | `USER_NOT_FOUND`        | JWT references a deleted user |
| 403 | `ACCOUNT_RESTRICTED`    | Ban guard blocked a write |
| 403 | `ACCOUNT_DELETED`       | User has `isDeleted = true` |
| 403 | `CANNOT_CONTACT`        | One of the two people blocked the other; never says which |
| 400 | `INVALID_LOCAL_ID`      | A message's `localId` is not a string of 1 to 100 characters |
| 403 | (Double-Check failure)  | Withdrawal frozen, `data.status = 'FROZEN_DISPUTE'` |
| 409 | (deposit conflict)      | Webhook attempted to confirm a non-PENDING deposit |
| 503 | (oracle / webhook)      | Live rate unavailable / webhook secret unset |

---

## Compliance footnotes

1. All monetary fields are USDC unless explicitly suffixed `Ghs` or `Fiat`.
2. Timestamps are ISO-8601 (RFC 3339).
3. File uploads are `multipart/form-data`; image-only routes accept
   `jpeg / jpg / png` ≤ 5 MB.
4. The `V2 ledger split` is enforced at the schema level. The legacy
   `lockedBalance` column was dropped in **Phase J (2026-05-25)** along
   with `ghsBalance` — both were write-dead V1 buckets. Active escrow
   now lives in `escrowLockedBalance`; the GHS hologram is computed
   `availableBalance × yellowCardRate` on read.
5. Banned users keep `GET` access. They cannot mutate state; the
   ban guard returns `403 ACCOUNT_RESTRICTED` with `appealEmail`.

*Update this contract whenever a route signature changes. The contract
is the source of truth.*
