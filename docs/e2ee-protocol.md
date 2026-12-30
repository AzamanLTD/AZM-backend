# AZAMAN E2EE Protocol v1 — Contract

Status: **P0 architecture remediation (r40)**. Replaces the previous
`e2eeService.js` construction, which was internally inconsistent (the X3DH
terms used by `establishSession()` and `acceptSession()` were different DH
exchanges, so the two sides could never derive the same secret) and stored
server-side private key material, which made the server a decryption
authority.

This document is the binding contract between the backend
(`services/e2ee/protocol.js` — reference implementation) and any client
implementation (Flutter `packages/e2ee_protocol`). Both must pass the same
byte-level test vectors (`__tests__/e2ee-protocol.test.js`,
`packages/e2ee_protocol/test/e2ee_protocol_test.dart`).

## 1. Design decision (audit item H)

The protocol is the **published Signal X3DH and Double Ratchet
specifications**, implemented on standard, audited primitives:

| Purpose | Primitive | Backend | Client |
|---|---|---|---|
| DH agreement | X25519 (raw scalarmult output) | libsodium `crypto_scalarmult` | `cryptography` X25519 |
| Identity signing | Ed25519 detached signatures | libsodium `crypto_sign_detached` | `cryptography` Ed25519 |
| Root/chain KDF | HKDF-SHA256 / HMAC-SHA256 (RFC 5869 / RFC 2104) | `node:crypto` | `cryptography` Hmac/Hkdf |
| Message AEAD | ChaCha20-Poly1305 (IETF, RFC 8439), 12-byte nonce, 32-byte key | libsodium `crypto_aead_chacha20poly1305_ietf` | `cryptography` Chacha20.poly1305Aead |

No new cryptographic construction is invented: the KDF constructions are
the Signal specifications' own; HKDF/HMAC/ChaCha20-Poly1305 are IETF RFCs.

## 2. Key model (server-blind)

The server is a **key directory only**. It stores and serves public keys; it
never generates, stores, transforms or returns private key material.
Private keys live only in the client OS keystore/secure storage.

- **Signing identity** `IKsig`: Ed25519 keypair, per device. Public key is the
  durable identity anchor and safety-number source.
- **DH identity** `IK`: X25519 keypair, per device, bound to `IKsig` at
  registration (§4). This is the DH identity used by X3DH.
- **Signed prekey (SPK)**: X25519 keypair, rotated by the client. Signed by
  `IKsig` (§4).
- **One-time prekeys (OPK)**: X25519 keypairs; public parts uploaded in
  batches and atomically claimed by the server on bundle fetch (§5).
- **Device**: a `(user, deviceId)` pair with its own keys. v1 supports one
  active device per user; the model is per-device from day one.

## 3. Registration (POST /api/e2ee/devices)

Client sends `deviceId`, `signingPublicKey` (Ed25519 pub, b64),
`identityPublicKey` (X25519 pub, b64), `identityBindingSignature`,
`signedPreKey { keyId, publicKey (X25519 pub, b64), signature }`,
`oneTimePreKeys [{ keyId, publicKey }]` (≤100).

The server verifies (fail-closed 400 otherwise):
- binding signature: Ed25519-verify over
  `"azaman-e2ee-v1-device-bind|" + b64(identityPublicKey) + "|" + b64(signingPublicKey)`
- SPK signature: Ed25519-verify over
  `"azaman-e2ee-v1-spk|" + String(keyId) + "|" + b64(spk.publicKey)`

Store: public fields only. A re-registration with the same deviceId replaces
the device's keys (key rotation path).

## 4. X3DH (session establishment)

Exactly the Signal X3DH spec. Initiator (Alice) fetches Bob's bundle
(`signingPublicKey, identityPublicKey, signedPreKey, oneTimePreKey?`).
She verifies the SPK signature and the device binding before use.

Alice generates ephemeral `EKa` and computes:

```
DH1 = X25519(IKa_priv,  SPKb_pub)
DH2 = X25519(EKa_priv,  IKb_pub)
DH3 = X25519(EKa_priv,  SPKb_pub)
DH4 = X25519(EKa_priv,  OPKb_pub)   // omitted only if no OPK available
SK  = HKDF-SHA256(ikm = F || DH1 || DH2 || DH3 [|| DH4],
                  salt = 0x00 * 32, info = "AZAMAN-X3DH-v1", L = 32)
F   = 32 bytes of 0xFF (Signal's KDF input prefix)
```

Bob computes the mirror DHs (`DH(SPKb_priv, IKa_pub)`, `DH(IKb_priv, EKa_pub)`,
`DH(SPKb_priv, EKa_pub)`, `DH(OPKb_priv, EKa_pub)`), same KDF → identical SK.
Both sides derive the **same** SK — proven by an explicit per-term test.

## 5. One-time prekey claim (GET /api/e2ee/keys/:userId)

A bundle fetch CONSUMES one of the target's one-time prekeys, so it is a
resource claim, not a free public-key read. It is therefore
authorization-gated AND rate-limited (r40.3):

1. **Relationship gate.** The authenticated caller must share an existing
   `PERSONAL` conversation with the target user; otherwise the claim is
   refused with `403 E2EE_NO_RELATIONSHIP` and NOTHING is consumed. This is
   the same pairwise contract the message path enforces
   (`E2EE_NOT_PAIRWISE`, §8): an E2EE session can only be established inside
   an existing personal conversation, so a bundle for a non-conversation peer
   is by definition unusable — strangers can never drain a victim's OPK
   pool, no matter how many times they probe. Self-fetch is refused the same
   way (an E2EE session with yourself is meaningless; the device already
   holds its own keys). The fingerprint endpoints (`GET /fingerprint/:userId`)
   stay open by design: safety numbers are made to be shared and consume no
   resources.
2. **Per-pair rate limit.** `e2eeBundleLimiter`: at most **10 claims per
   15 minutes per (claimant, target) pair** — a user who DOES share a
   conversation with the victim cannot hammer the endpoint to drain their
   pool either; the limit is per pair, so one abusive relationship never
   throttles a claimant's sessions with other peers. Fail-safe tier (the
   same posture as the financial tier): a Redis outage degrades the limiter
   to an in-process memory limiter with identical thresholds, never to
   unlimited claims. The claimant is MANDATORY at the service boundary too
   (`fetchBundle` refuses an anonymous claim with `E2EE_CLAIMANT_REQUIRED`) —
   the security parameter is not something a caller may omit.
3. **Claim audit trail.** Each claim records `claimedBy` (the claimant's
   user id) on the consumed OPK row, so OPK-drain abuse is forensically
   attributable.

The claim itself is atomic: one unused OPK with a single
`UPDATE ... WHERE id = (SELECT ... FOR UPDATE SKIP LOCKED LIMIT 1) RETURNING`
statement. Concurrent bundle fetches receive distinct OPKs — proven by a
concurrent PostgreSQL test, and a hostile-probe test proves an
unrelated/abusive caller cannot exhaust an arbitrary user's pool.

## 6. Double Ratchet (message state)

Signal Double Ratchet spec, per session (one session per pair of devices):

- `KDF_RK(rk, dh_out)` = HKDF-SHA256(ikm = dh_out, salt = rk,
  info = `"AZAMAN-DR-v1-rk"`, L = 64) → `(rk', ck')` (32 || 32).
- `KDF_CK(ck)` = HMAC-SHA256(ck, 0x01) → `mk`; HMAC-SHA256(ck, 0x02) → `ck'`.
- Alice init: `DHs = EKa pair, DHr = SPKb_pub`,
  `(RK, CKs) = KDF_RK(SK, X25519(EKa_priv, SPKb_pub))`, `CKr = null, Ns=0,Nr=0,PN=0`.
- Bob init: `DHs = SPKb pair, DHr = null, RK = SK, CKs = CKr = null`.
- Encrypt: if `CKr == null && DHr != null` (or on reply turnaround) follow the
  spec's DH-step (`(RK, CKr) = KDF_RK(RK, X25519(DHs_priv, header.dh))` before
  deriving sending chains). Header: `{ dh (ratchet pub), pn, n }`.
- Out-of-order delivery: skipped message keys cached per
  `(header.dh, n)`. TWO bounds (both must be implemented by every client):
  - **MAX_SKIP = 1000** per chain — a message may jump at most 1000
    positions ahead of the receiving chain head (`until + 1 - recvCount >
    MAX_SKIP` throws `E2EE_TOO_MANY_SKIPPED`). This is the Signal spec's
    SKIP cap.
  - **MAX_SKIPPED_CACHE = 2000** globally across ALL chains — total
    retained skipped-key state is capped; the cache evicts FIFO
    (oldest-insert first) once full. Signal bounds skipped key material
    globally, not just per-chain: without this second bound an attacker can
    force unbounded retained key state via many sparse headers.
- Replay: an accepted `(dh, n)` is consumed; the skipped-key cache rejects
  duplicates; message keys are single-use.

## 7. Message encryption and envelope

- Message key `mk` (32 bytes) encrypts the UTF-8 plaintext with
  ChaCha20-Poly1305 (IETF). **Nonce** = first 12 bytes of
  HMAC-SHA256(`mk`, `"AZAMAN-DR-v1-nonce"`). Because `mk` is single-use
  (chain advance), nonce reuse is impossible by construction.
- **Canonical header encoding** (byte-identical in every implementation —
  no JSON, no whitespace ambiguity; UTF-8 ASCII, `|`-delimited):
  `"azaman-dr-v1|" + header.dh + "|" + header.pn + "|" + header.n"`
  where `dh` is the b64 ratchet public key string exactly as it appears in
  the envelope, and `pn`/`n` are plain decimal integers. A header is valid
  only if `dh` is a string and `pn`/`n` are integers — anything else throws
  `E2EE_INVALID_HEADER` before any crypto runs.
- **Associated data (AD)** authenticated by the AEAD. Following the Signal
  spec (AD' = AD || header), the AEAD associated data is the exact
  byte concatenation of two UTF-8 strings:

  1. Context binding:
     `"azaman-e2ee-v1|" + conversationId + "|" + senderDeviceId + "|"
      + senderIdentityKey + "|" + recipientIdentityKey"`
     where `conversationId` and `senderDeviceId` are the plain strings from
     the message transport (§8), and `senderIdentityKey` /
     `recipientIdentityKey` are the b64 X25519 identity public keys of the
     sender and recipient as stored in the key directory.
  2. Canonical header encoding (above), including its own
     `"azaman-dr-v1|"` prefix.

  So the full AD is:
  `"azaman-e2ee-v1|" + conversationId + "|" + senderDeviceId + "|"
   + senderIdentityKey + "|" + recipientIdentityKey
   + "azaman-dr-v1|" + dh + "|" + pn + "|" + n`

  This binds every ciphertext to the conversation, the sender's DEVICE and
  identity, the recipient's identity, AND every header byte (`dh`, `pn`,
  `n`) — a valid ciphertext cannot be transplanted to another conversation,
  another sender device, or another header and remain authentic (proven by
  cross-conversation / bad-context tests).

Wire/persistence envelope (JSON, stored verbatim in `Message.e2eeEnvelope`):

```json
{
  "v": 1,
  "deviceId": "<sender device id>",
  "ik": "<b64 sender X25519 identity pub>",
  "ek": "<b64 sender ephemeral pub — present only on the session-initiating message>",
  "spkId": <int>,
  "otpkId": <int | null>,
  "h": { "dh": "<b64 ratchet pub>", "pn": <int>, "n": <int> },
  "nonce": "<b64 12 bytes>",
  "ct": "<b64 ciphertext+tag>"
}
```

## 8. Message transport (conversation API)

- `POST /:conversationId/messages` with `body.e2ee` (envelope): the server
  validates shape/ownership/size only, stores `content = ''`,
  `e2eeEnvelope = envelope`, and returns/emits the envelope. Specifically:
  - `E2EE_NOT_PAIRWISE` (400): E2EE is only accepted for `PERSONAL`
    conversations (§5 uses the same pairwise contract at bundle claim).
  - `E2EE_SENDER_IDENTITY_MISMATCH` (403): `envelope.deviceId` and
    `envelope.ik` must match one of the caller's OWN active registered
    devices — the API caller must own the cryptographic sender identity.
  - The serialized envelope must be ≤ **131072 bytes** (`E2EE envelope too
    large.`, 400).
  - If `text` and `e2ee` are both present the request is rejected (no
    silent plaintext leak). Plaintext `text` remains available for non-E2EE
    clients (explicit legacy mode).
- `GET /:conversationId/messages` returns `e2eeEnvelope` and `isE2EE: true`
  for envelope messages (`text` is empty). The server cannot decrypt them.

## 9. Rotation, key change, recovery

- **Rotation**: client re-registers (same or new deviceId) with new keys.
  The old device row is replaced/deactivated; peers see a changed
  `identityPublicKey` and show the key-change banner (client-side check).
  Old sessions keep working until a new session is established.
- **Reinstallation**: private keys are unrecoverable by design; a reinstall
  registers as a new device. Old ciphertexts stay decryptable only by the
  device that participated in the session — losing the device loses the
  history (documented, standard E2EE trade-off).
- **Server compromise**: the key directory gives the attacker no ability to
  decrypt any envelope — proven by a test that reconstructs a message from
  database state alone and fails.

## 10. Scope

- v1 covers TEXT messages. Attachments/media and dispute evidence are
  **explicitly excluded** from the E2EE guarantee and remain plaintext/url
  references; they must be addressed by a future contract revision before
  being covered.

## 11. Friendship pilot and consent

The mobile friendship path is a closed text-only pilot. Installing
`20270106113000_friend_encryption_consent` enables no conversation. The default
for `AZM_E2EE_ENABLED` remains off. Every API instance needs the new code and
the database guards before any pilot use.

An authenticated participant reads `GET /api/e2ee/friendships/:friendshipId`.
The response identifies the account, peer and friendship. When enabled, it
also supplies the current public device bindings without claiming prekeys.
The client verifies the bindings and obtains an explicit decision from the
account holder. The same route accepts a POST containing `deviceId`,
`identityPublicKey`, `signingPublicKey`, `peerDeviceId`, `peerIdentityPublicKey`
and `peerSigningPublicKey`. The authenticated account determines which side
approves. This is an account decision tied to registered signed identities.
It is not an independent human verification of the person at the other end.

The first approval pauses ordinary writes by the person who approved. Their
history reports `encryptionPending` while the other person can still use
ordinary chat. This check also applies to old clients, edits, forwards, story
replies and delayed link previews. Only two approvals for the same currently
active pair set `required`. From then on the only user
message accepted is a validated envelope on the dedicated delivery path.
The history API also returns `encryptionRequired`. A client must stop sending
when the mode is required but `ready` is false, or the current state cannot
be established. Never retry as plaintext. Replacing or revoking either
device invalidates the approvals. Both people must confirm the new pair.
Disabling the relay does not undo the restriction. The status read still
answers without disclosing bindings.

Existing history is not rewritten. Receipt and transaction cards remain
server records. The pilot does not provide private attachments, groups,
restoration of lost keys or encrypted business chats. Legacy send, quote,
edit, story reply and forward paths cannot add ordinary content after
activation. An accepted friend may still read earlier shared messages.

### First approval rollout and rollback

Keep the pilot closed during rollout. The owner must separately apply
`20270106120000_friend_first_approval` after the original consent migration.
The automatic overlay does not include this follow-up. The file checks for
the enabled trigger and replaces only its function. It changes no rows and
enables no feature.

The approval service locks the friendship for update. An ordinary writer
takes a shared lock on the same row, then reads the sender's approval in a
separate statement at PostgreSQL's default read committed isolation. A write
that won the lock can finish before approval. A writer waiting behind an
approval must see the committed decision. Avoid combining those two reads
into one statement, which could take its snapshot before waiting.

Before the pilot, the owner can run `infra/check-friend-approval.sql` in a
read-only session with the intended application schema first on the search
path. It checks five database prerequisites without reading account rows.
A missing active-device index or a missing or disabled trigger blocks the
pilot. The check looks for `E2EEDevice_one_active_per_user` on the device
table in that schema. It must immediately enforce uniqueness on the user
identifier for active rows only. A differently named index cannot certify
this release. For example, a spare index can temporarily hide an incorrect
definition under the expected name. A fresh schema and the two approval
migrations alone do not establish this prerequisite. If the check fails,
keep the pilot disabled and review the database definition with the owner.
Never remove user devices to turn the check green.

The sender check recognizes this release's function text and may
require review after formatting or implementation changes. It is a release
check, not a proof of correctness. Keep the gate off if any result is false.

The first-approval regression suites share a synthetic fixture. The in-memory
suite verifies both roles and the trigger rules sequentially. The companion
`__tests__/friend-first-approval.pg.test.js` suite requires a disposable local
PostgreSQL database named `azm_test` in `TEST_DATABASE_URL`. It creates its
own schema, uses the two migration files in order, and removes only its
fixture schema. It does not use the live application tables.

Two real sessions exercise the write order. PostgreSQL must report a
blocking relationship before the first transaction is resolved. Approval
that commits first blocks the approving sender's ordinary write. A rollback
releases that writer. A message that held the lock first remains in history,
and an ordinary edit after approval is refused. Run both suites before
enabling the pilot. They do not verify device trust or phone-to-phone
interoperability.

The Prisma default for `E2EEDevice.enrollmentId` uses PostgreSQL's canonical
parentheses for the UUID cast. This avoids a spurious schema diff. Existing
registrations do not need an update. A clean Prisma comparison does not
confirm the trigger functions, so check the separate approval migration too.

For an application rollback, retain both guards and keep the pilot closed.
If a database rollback is unavoidable, first stop ordinary direct-message
writes and approvals across all instances. The owner can restore just the
`CREATE OR REPLACE FUNCTION direct_message_private_guard()` definition from
`20270106113000_friend_encryption_consent` in a transaction. Preserve the
trigger, device bindings, approvals and permanent conversation locks. This
restores only mutual protection. Do not resume writes for pending senders
until the first-approval protection is restored and verified.
