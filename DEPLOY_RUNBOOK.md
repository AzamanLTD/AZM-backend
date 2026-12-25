# Production Deploy Runbook — Smart Escrow + Business Accounts

## Deploying schema changes

Deploys are MANUAL: the live service has `autoDeploy: false`, so moving `main`
deploys nothing by itself. Today the live Build Command does not run the release
chain (see the ACTUAL table below); once the PROPOSED build command is applied,
a deploy from `main` will run the full chain before the new version receives
traffic.

**Schema authority (single, unambiguous):** production DDL is deployed
EXCLUSIVELY by the overlay installers. `prisma migrate deploy` is NOT part
of any deploy path — release, boot, or manual — and the production database
intentionally carries NO `_prisma_migrations` table. Never run `prisma
migrate deploy` or `prisma migrate resolve` against production: the
historical `prisma/migrations` chain is retained only as development
history for fresh disposable dev/test databases, and its baseline
(`20260614000000_baseline_db_push_drift`) assumes a `db push`-shaped
database production has drifted away from. New schema invariants go into
the appropriate `infra/install-*-overlay.js`, with the installer preflight
raising loudly on contradictory historical data instead of auto-repairing
it. (The `20260920060000_r15_receipt_available_unique` migration file was
removed for exactly this reason — the fiat-liquidity overlay creates that
unique index.)

## Deployment state: ACTUAL vs PROPOSED (read this before deploying)

Verified read-only against the Render API on **2026-11-17 12:56 UTC** for service
`AZM-backend` (`srv-da1pvvrncjis73fru9fg`, Frankfurt).

### ACTUAL live configuration (last verified 2026-11-17 12:56 UTC)

| Setting | Live value |
| --- | --- |
| Compute plan | `free` |
| Auto-deploy | off (`autoDeployTrigger: off`) — deploys are manual |
| Linked branch | `main` |
| Build Command | `npm install && npm run build && node infra/install-e2ee-server-blind-overlay.js && node infra/install-inventory-restock-overlay.js && node infra/install-reservation-capacity-overlay.js` |
| Pre-Deploy Command | `npm run release` is CONFIGURED but the Free plan does NOT execute it |
| Start Command | `node index.js` |
| Currently deployed commit | `48c17ab10248` (2026-10-15T16:59:51Z) |
| Approved production database | host `ep-crimson-cell-ab81e3bp.eu-west-2.aws.neon.tech`, port `5432`, database `neondb` |

**What that means today:** the live Build Command installs only three overlays
and the Pre-Deploy step never runs, so **the release chain does not execute on
deploy at all**. Every table the new release needs is therefore NOT provisioned
by deploying this branch. Do not describe the release chain as a live setting:
it is not one.

### PROPOSED configuration (NOT APPLIED — requires an operator change)

| Setting | Proposed value |
| --- | --- |
| Build Command | `npm install && npm run build && npm run release` |
| Pre-Deploy Command | none (the Free plan does not execute one) |
| Deploy trigger | manual only |
| Chain position | the full 42-step release chain (`npm run release`) runs in the Build Command, after `npm run build` and before the new version receives traffic |
| Guard | `npm run release` begins with `infra/verify-release-target.js` |

Nothing in this section is live. `render.yaml` is **proposed** configuration
too: its service name (`azaman-backend`) does not match the live service
(`AZM-backend`), and applying it blindly would propose creating a second service.
Treat that file as documentation of the intended state until an operator changes
the real setting, and never sync it without reading its header.

### Release authorization: one signed release, not a service-wide token

The Build Command's guard checks the Render identity signals — but a local shell
can export every one of them, so those variables are identity, not proof. The
production allow therefore also requires a signature that binds ONE release:

| Bound fact | Where it comes from |
| --- | --- |
| approved service ID | signed payload, compared with `RENDER_SERVICE_ID` |
| canonical branch | signed payload, compared with `RENDER_GIT_BRANCH` |
| **exact deploy commit** | signed payload, compared with `RENDER_GIT_COMMIT` |
| production database identity | signed payload, compared with `DATABASE_URL` |
| issuance time + expiry | signed payload, checked against the clock |

`RENDER_GIT_COMMIT` is the commit SHA of the deploy Render is building; Render
documents it under default environment variables as available at build time and
runtime. That is what makes the binding real at the phase where `npm run release`
runs.

**What the service's `DATABASE_URL` may carry.**
- **Host:** the approved database's **direct** host. Neon's pooled address (the
  same endpoint id with `-pooler`) is refused, because DDL must not run through
  PgBouncer.
- **Parameters:** only `sslmode`, `sslcert`, `sslrootcert`, `application_name`,
  `connect_timeout`, `schema` (`public` only) and `channel_binding` (`disable`,
  `prefer` or `require`). Neon adds `channel_binding=require` to the connection
  strings it hands out. Each may appear once: a repeated key is refused, because
  the database libraries keep its last value. Anything else, such as `pgbouncer`
  or `connection_limit`, is refused.
- **Refusals:** a refusal names a refused parameter, when the name is on the
  guard's fixed list, or says which part of the identity differs. It never prints
  a value, a host or a credential.
- **Why this was added:** this was added on 2026-12-01, after a build refused
  Render's URL with only the code `RELEASE_REFUSED_UNEXPECTED_URL_PARAMETERS`.

**Operator procedure for one release — six steps, in this order**

Render's own semantics decide the order, because saving an environment variable
and deploying are separate actions:

| Render action | What it does |
| --- | --- |
| **Save only** | Stores the changed environment. Does **not** build or deploy; the running instance keeps its current environment. |
| **Save and deploy** | Stores the change **and** starts a deploy immediately, using the newest commit on the tracked branch. |
| **Save, rebuild and deploy** | Stores the change, then rebuilds and deploys the current commit. |

1. **Select and verify the exact commit.** Decide the SHA to release and confirm
   it is the commit you mean: it is on `main` after your approved merge, its CI
   lanes are green on that SHA, and its tree is the one you reviewed. Convert to
   the full 40-character SHA; that is what the authorization will name.
2. **Mint the authorization on an operator-controlled machine.** Sign with the
   operator's key or the release deputy's key (see "Who may sign" below). Either
   private key lives outside the repository, outside CI and outside chat; it is
   never copied into Render, and never printed.

   ```
   node infra/sign-deploy-authorization.js --key /secure/offline/azm-release-auth.key --commit <full-sha> --ttl-minutes 10
   ```

   The token is printed on stdout, and the signed payload, commit and validity
   window on stderr. One token authorizes one commit; a second release needs its
   own token.
3. **Stage the token in Render without starting an unauthorized build.** The
   approved service has auto-deploy off, so use **Save only** when adding
   `AZM_DEPLOY_AUTH_TOKEN`. Nothing is built, and the running instance keeps its
   previous environment until the next deploy. Do not use Save and deploy here:
   that path deploys whatever the branch head is, which may not be the commit you
   signed.
4. **Trigger the deployment of exactly the signed commit.** Start a manual deploy
   of that commit. Render runs the Build Command
   (`npm install && npm run build && npm run release`); because the token is
   available at build time, the guard can compare the signed commit with
   `RENDER_GIT_COMMIT` for *this* build. A mismatch fails the build before any
   installer runs, so no partial DDL is possible.
5. **Verify the release result.** In the build log confirm the guard's
   `RELEASE_TARGET_PRODUCTION` line, the installer summary
   (`installed=true`, `depositClaims`/`witnessClaims`/`quarantined`, `conflicts=0`)
   and a zero exit. In the dashboard confirm the deployed commit is the SHA you
   signed.
6. **Remove the token, and expect the next deploy to need its own.** Delete
   `AZM_DEPLOY_AUTH_TOKEN` and use **Save only**. That stops future builds from
   inheriting it, without triggering a deploy and therefore without running the
   release chain a second time.

**Runtime exposure of the token is real, and bounded.** Render makes environment
variables available at both build time and runtime, so for the lifetime of the
instance built in step 4 the token is in the process environment, and a deploy
that reuses the saved environment would carry it forward. Two things bound the
exposure: the token expires on its own (10 minutes in the command above, 60 at
most), and step 6 removes it from the saved environment so later builds do not
inherit it. It is **not** a build-only secret, and it must never be treated as
one. Because the value expires, a later deploy on the same service must be
authorized with a freshly minted token: a build without one fails closed at the
guard, which is the intended behaviour, not a misconfiguration.

**Replay scope, restated.** A token that is still inside its window can be
replayed, but only for the same service, branch, commit and database. It cannot
authorize a different release. It is not single-use.

**Failure behaviour (fail closed, every case).**

| Condition | Code |
| --- | --- |
| no token | `RELEASE_REFUSED_NO_DEPLOY_AUTHORIZATION` |
| malformed token or bad signature | `RELEASE_REFUSED_INVALID_DEPLOY_AUTHORIZATION` |
| wrong service | `RELEASE_REFUSED_AUTH_SERVICE` |
| wrong branch | `RELEASE_REFUSED_AUTH_BRANCH` |
| wrong or missing commit | `RELEASE_REFUSED_AUTH_COMMIT` |
| wrong database identity | `RELEASE_REFUSED_AUTH_DATABASE` |
| expired | `RELEASE_REFUSED_AUTH_EXPIRED` |
| issued in the future | `RELEASE_REFUSED_AUTH_NOT_YET_VALID` |
| window longer than 60 minutes | `RELEASE_REFUSED_AUTH_WINDOW_TOO_LONG` |

**Replay scope, stated plainly.** This is NOT single-use authorization. There is
no nonce store: a genuine one-use mechanism would need persistent state in the
production database before the guard has decided the target is production, or an
external service the release chain cannot depend on. The residual capability is
that the SAME token can be replayed — but only for the same service, branch,
commit and database, and only until it expires (15 minutes by default, 60 at
most). It cannot authorize any other release. Do not describe it as one-time.

**Key rotated on 2026-12-01.** The key pinned on 2026-11-17 was generated in an agent workspace, and its private half was left readable there. It is retired (`RETIRED_DEPLOY_AUTH_KEYS` in `infra/lib/releaseTargetGuard.js`), and a release signed with it is refused. The new private key was generated on the operator's own machine; it has never been in this repository, in CI or in an agent workspace.

**Who may sign (owner's decision, 2026-12-23).** Two keys are pinned, and either one authorizes a release:

| Signer | Pinned as | Where the private half is |
| --- | --- | --- |
| Operator (the owner) | `DEPLOY_AUTH.publicKeyPem` | With the owner |
| Release deputy | `DEPLOY_AUTH.deputyPublicKeyPem` | On the owner's computer, in the owner's Windows profile, outside every repository and worktree, readable only by that Windows account |

The owner asked for the deputy to run backend deploys, so that a release does not depend on the owner signing by hand.
This changes the earlier rule that only the operator could sign. It changes nothing else: the deputy's token is bound
to the same single service, branch, commit and database, for sixty minutes at most, and the six steps above still
apply. The guard's `RELEASE_TARGET_PRODUCTION` line in the build log says which of the two signed.

The cost is that anything running as that Windows user can read the deputy key. So treat a compromise of that computer
as a leak of the key. To withdraw it, delete `deputyPublicKeyPem`, add its body to `RETIRED_DEPLOY_AUTH_KEYS`, and
delete the private file; the operator's key keeps working.

**Trust assumption, not implied.** The signature proves possession of one of the
two pinned private keys. It is NOT cryptographic proof that Render started the
process; that cannot be established from inside a process. If either private key
leaks, the guard is defeated, which is why both keys live outside the
repository, and rotation is a reviewed change to the public keys pinned in
`infra/lib/releaseTargetGuard.js`.

### Account deletion: run its release step in a quiet window

`infra/install-account-deletion-overlay.js` creates three new tables and one trigger on `"User"`
(`accountDeletionRefuseCredit`, which refuses any update that would raise the balance of an account that is already
deleted). The tables take no lock on existing data. Creating the trigger needs a short lock on `"User"`, the busiest
table; if a long transaction is open, anything that writes `"User"` queues behind the install. So the installer runs the
trigger statement in its own transaction with `SET LOCAL lock_timeout = '5s'` and `statement_timeout = '30s'`. If the
lock is not free in time, the step stops with nothing changed and says to run it again; it is safe to re-run. Deploy
it at a quiet time (no settlement run, no payout batch, no deposit backlog), and if it stops on the lock, re-run it
rather than raising the timeouts.

Before the first release that installs it, run `scripts/closed-accounts-report.js` against the production database with a
read-only connection (`node scripts/closed-accounts-report.js --url <read-only url>`). It lists accounts already closed
(including by the old one-step delete route) that still hold a balance or an open item. The trigger applies to those
accounts the moment it exists, so each one needs a decision first: return the money or finish the item.

Money held for a closed account is listed at `GET /api/account-deletions/admin/inbound-funds`. A person returns it by
hand through the provider, then records it with `POST /api/account-deletions/admin/inbound-funds/:id/resolve`
(`REFUNDED` with the provider reference, or `DISMISSED` with a reason). A held amount can be settled once.

### The release chain has 43 `&&` segments including the guard and 42 commands

`package.json` `scripts.release` contains 43 `&&` segments — 1 guard
(`infra/verify-release-target.js`) followed by **42 commands** — so any
non-zero exit stops the chain before the next step. The last command is
`infra/verify-authority-boundary.js`; nothing may be appended after it. Every
document in this repository describes the same count and the same ordering.

### Azaman-New is NOT provisioned by this chain

`bootstrap-azaman-new.yml` previously ran `npm run release` against a different
database. The guard now refuses that by design, and the workflow step stops with
an explicit error instead of borrowing production authority. Azaman-New needs its
own separately reviewed provisioning path; the production guard is not broadened
to accommodate it.

### What runs where (once the proposal is applied)

| Path | Installers | Barrier? |
| --- | --- | --- |
| Build (manual deploy of `main`) | target guard + all 42 release steps | YES — completes before traffic |
| Pre-Deploy | none (Free plan) | n/a |
| Boot (`infra/autoRelease.js`) | its own smaller subset, non-fatal | NO |

**Not provisioned at boot, ever:** `ProviderSettlementWitness` (release step 12),
`ProviderObservationClaim` (step 40), `AppUnlockTotpClaim` (step 41) and
`ActionStepUpGrant` (step 39). These exist only if a release chain ran. The boot
path must not be given them: `server.js` calls `bootTreasury` without awaiting
it and every boot installer failure is non-fatal, so it cannot be the barrier
money paths depend on.

### Release-chain ordering that must not drift

Step numbers below count COMMANDS, with the guard excluded: segment 15 of the
`&&` chain is step 14 here. The two conventions differ by one, so a step number
quoted without saying which convention it uses is ambiguous — say which.

1. `infra/verify-release-target.js` — proves the context: approved Render
   service, canonical branch, no preview, and the exact approved database
   identity. It exits non-zero on anything else, so `&&` stops the chain before
   the first installer.
2. `infra/install-wp-i-settlement-witness.js` (step 12) — creates
   `ProviderSettlementWitness`.
3. `infra/install-wp-i-observation-wallet-overlay.js` (step 14) — adds
   `FiatProviderEvent.walletAccount`. It must follow step 13
   (`install-fiat-liquidity-overlay.js`, which creates the table). No step reads
   this column yet: the backfill at step 40 reads `walletAccount` from
   `ProviderSettlementWitness`, a different table. Keeping the column ahead of
   step 40 reserves the slot a wallet-scoped reader will need, and that
   wallet-scoped identity is a separate all-or-nothing cut-over, not this change.
4. `infra/install-order-expiry-overlay.js` (step 35) installs order expiry settings.
5. `infra/install-booking-expiry-overlay.js` (step 36) adds booking expiry fields.
   Both precede the account deletion overlay and the authentication installers.
6. `infra/install-app-schema-overlay.js` (step 38) — applies the app migrations
   no other step applies (13 to 24 Dec 2026 and one from October). Each migration
   is one transaction and is skipped when it is already there. A new migration
   goes in its list, or in another installer; a test refuses one that is in
   neither. `20261224120000_chat_send_once` adds a nullable
   `sendOnceId` and a unique index to `Message`, `DirectMessage`,
   `TicketMessage` and `GroupMessage`, so a message sent again after a lost
   answer is stored once. It must be in place before the new server starts: the
   server reads the column. Nothing is backfilled. Messages already stored keep
   an empty `sendOnceId`, which the index never compares, so old duplicates
   cannot stop it. New messages wait while each index is built, and the step
   gives up after five seconds if a table is busy; run it again then. The older
   server keeps working with the column there, so a rollback leaves it alone.
   After it, `20261224180000_sms_code_store` creates `SmsCode` and
   `SmsCodeSendLimit`, where texted codes are kept when `REDIS_URL` is not set.
   It touches no existing table. If the server starts first it refuses to text
   or check codes until the tables are there, and everything else works. Texting
   a code also needs `SMS_PROVIDER` with its keys, and `OTP_HASH_SECRET`.
   `20261224230000_attempt_limits` creates `AttemptLimit`, where wrong PIN and
   authenticator guesses are counted when `REDIS_URL` is not set. It touches no
   existing table. Until it is there, app unlock by PIN is refused.
   `20261224200000_azaman_team_roles` creates the empty table
   `AzamanTeamRole`. Put it in place before the new server starts: without it
   nobody shows a badge, and deleting an account fails because the server empties this table
   too. It changes no existing table, and a rollback leaves it alone. It
   replaces `20261224180000_dev_badge`: a database that already ran that one
   keeps the unused table `DevBadge`, and its developers are copied.
   `20261224190000_authenticator_backup_codes` creates `AuthenticatorBackupCodes`
   and touches no existing table. If the server starts first, backup codes can be
   neither made nor used and an account cannot be erased until the table is
   there; signing in with an authenticator code does not read it.
   The latest, `20261224210000_support_desk`, creates the empty tables
   `SupportConversation`, `SupportMessage`, `SupportAgent` and `SupportShift`.
   Put it in place before the new server starts: without it writing to support,
   exporting an account's data and deleting an account fail. It changes no
   existing table, and a rollback leaves it alone.
   `20261224210000_password_reset` creates `PasswordReset` and touches no
   existing table. If the server starts first, passwords cannot be reset and an
   account cannot be erased until the table is there.
   `20261224233000_trusted_devices` creates the empty table `TrustedDevice` and
   touches no existing table. Put it in place before the new server starts:
   without it signing out other devices or everywhere, exporting an account's
   data and deleting an account fail. Signing in and refreshing do not need it.
7. `infra/install-provider-observation-claim.js` (step 40) — creates
   `ProviderObservationClaim` and backfills it, so it must follow step 12.
8. `infra/install-app-unlock-totp-claim.js` (step 41).
9. `infra/verify-authority-boundary.js` (step 42) — the final gate; nothing may
   be appended after it.

Schema provisioning activates no authority and starts no provider
reconciliation. It only creates tables, indexes and constraints.

**One ordering hazard that is not a chain step, and a decision already taken.**
The column installed by step 14 is deliberately NOT declared in
`prisma/schema.prisma` yet. Declaring it makes the Prisma client select it on
EVERY `FiatProviderEvent` read, so any database where the column is absent fails
all of those reads, not just a future wallet feature. That is measured, not
theoretical: the p5d authority suite re-provisions the table through
`install-fiat-liquidity-overlay.js`, which recreates it without the new column, so
with the field declared that suite's reads returned 500 and `walletAccount` was
gone from the database afterwards; with the field removed the same provisioning
path passes 63/63. A model field is added only together with a wallet-scoped
reader AND with the provisioning that creates the column in every environment,
including the test suites and the CI installer sequence. Nothing reads the column
today, so declaring it now would buy nothing and break that path.

### Operations that stay separate DBA / operator procedures

- **Provider-observation backfill review.** `node
  infra/install-provider-observation-claim.js --dry-run` reports deposits,
  witnesses, skipped observations and historical collisions without writing.
- **Historical cross-path collisions.** The backfill QUARANTINES a reference
  whose money was used on both paths: it writes a claim with no legitimate
  owner, so both economic paths fail closed (`OBSERVATION_QUARANTINED`) until an
  operator resolves the history by hand. The installer never picks a winner.
- **The backfill blocks claim-table writers, so give it a window.** The claim
  overlay runs inside the same transaction as the claim writes, and PostgreSQL
  takes a `ShareLock` for its `CREATE INDEX` statements, which conflicts with the
  `RowExclusiveLock` every `INSERT`/`UPDATE`/`DELETE` takes. Live provider-claim
  traffic waits for the whole backfill. `IF NOT EXISTS` does not help: the lock is
  taken before the existing index can make the statement a no-op, so pre-installing
  the overlay does not remove the window. The installer header records the measured
  behaviour and what a redesign would cost; none is implemented. Schedule it as a
  maintenance-window operation until production wait times have been measured.
- **Known weaknesses in WP-I, with the decision each one needs.** Recorded from
  an adversarial review of the claim path on 2026-11-18, so they are not
  rediscovered as new.
  - *Doubtful evidence is left unclaimed, not blocked.* A deposit whose Moolre
    evidence is contradictory or ambiguous is reported and skipped; its
    observation stays free, so the treasury path can still spend it. The safer
    money default is to quarantine the key, but that must not happen until an
    operator surface exists (next bullet), or a false positive becomes
    unbreakable. **Decision required before the backfill runs on production.**
  - *No operator surface for quarantine.* Nothing in the app reads
    `QUARANTINE` claim rows, and the recovery sweep rethrows a refused claim, so
    a paid deposit can sit `PENDING` with only a log line. Needs a parked
    terminal state, a read-only admin listing and a periodic count.
  - *The signature protects the release chain, not the database.* Any process
    holding the production `DATABASE_URL` and DDL rights can run these
    installers directly, including a compromised dependency. Needs a migration
    role with DDL and a runtime role without it before the guard can be called
    the only barrier.
  - *Moolre reference uniqueness is unproven.* The claim key
    `moolre|collection|<ref>` has no account dimension, while the service
    refuses a reference seen against a different account. If references are only
    unique per account, one legitimate payment can be refused. Needs a provider
    answer or a trusted dimension in the key (a schema decision).
- **WP-I provenance role grants.** A least-privilege database role provisioned
  by an operator, never by the application boot path.
- **WP-H / WP-I authority activation.** Explicitly not enabled by any installer.

### Historical statements, corrected (do not follow them)

Dated so they cannot be mistaken for current instructions:

- Before 2026-11-17 this runbook described a chain of 18 installers, a working
  Pre-Deploy Command, and "push to `main` → Render runs `npm run release`". All
  three were wrong for the live Free-plan service: the chain is 31 steps,
  Pre-Deploy does not execute, and deploys are manual.
- The Build Command shown in older copies (three overlay installers) is the
  ACTUAL live value above, not a recommendation.
- Earlier prose claimed boot-time installers gave "the same installers" as the
  release. They do not, and boot is explicitly not a schema barrier.

## Free-plan Render deploy path

The **live azaman-backend Render service is on the Free plan** (verified
read-only against the Render API on 2026-10-15, alongside the release-path
preflight for the Marketplace Mix discovery surface). Its actual execution
paths are:

- **Build Command — ACTUAL (live today):** `npm install && npm run build && node infra/install-e2ee-server-blind-overlay.js && node infra/install-inventory-restock-overlay.js && node infra/install-reservation-capacity-overlay.js`
  — `prisma generate` plus three overlays. It does NOT include the release
  chain, so no release-provisioned table exists because of a deploy.
- **Build Command — PROPOSED (not applied):** `npm install && npm run build && npm run release`
  — the full 42-step chain, once, after the build. Until an operator applies
  this, production schema comes from nothing automatic.
- **Pre-Deploy Command:** configured as `npm run release` but NOT executed on
  the Free plan, so it is dead configuration today and must be removed rather
  than relied on. Release must never run through both build and pre-deploy.
- **Start Command**: `node index.js` → `server.js` → `bootTreasury(app, prisma)`
  → `infra/autoRelease.js` — the boot-time auto-release path runs at EVERY
  process start, in the background, non-fatal. Its current `main` sequence
  (source order, mid-way through the chain — NOT appended last):
  1. retail-checkout-integrity — since 2026-12-07 its stock release trigger
     returns held stock only for an order cancelled or refunded before
     delivery, and it drops `BusinessProduct."stockQty"`'s `DEFAULT 0`
     (catalogue-guarded) so a new product is untracked until a count is
     entered; in that same one-time block, products still at 0 that no stock
     count counted become untracked (owner decision 2026-12-07). It also adds
     `BusinessProduct."outOfStockDisplay"` (SHOW_SOLD_OUT | HIDE, CHECK).
     Same DDL as migration `20261207170000`.
  2. prod-drift-remediation — since 2026-12-01 it also creates
     `AdminRoleAssignment` and the seven control-plane tables
     (`ControlDepartment`, `ControlPermission`, `ControlDuty`,
     `StaffProfile`, `StaffPermissionGrant`, `StaffDutyAssignment`,
     `StaffActivityEvent`, from migration `20260828040000`). Production had
     never had them: every admin request failed closed with 503 ("Authorization
     check unavailable") because the admin role check reads
     `AdminRoleAssignment`. The control-plane migration is applied only while
     one of its tables is missing, so a boot never re-seeds what an admin
     changed.
  3. susu overlay
  4. transaction-quote overlay
  5. wallet-address overlay
  6. **Marketplace Discovery overlay (PR #349)**
  7. azamanId backfill
  8. **Business offered-categories overlay (PR #366)** — adds
     `BusinessProfile.offeredCategories` (`"BusinessCategory"[] NOT NULL
     DEFAULT ARRAY[]::"BusinessCategory"[]`, the exact `db push` shape) if
     absent and fail-closed validates the shape via pg_catalog
     (enum-array element type, NOT NULL, empty-array default).
  9. treasury lookup — the susu-foundation seed and id-number encryption
     run ONLY when the treasury row is missing or a forced release is
     requested; otherwise autoRelease skips both and finishes early.
  Separately, AFTER `autoRelease()` completes, `bootTreasury()` runs the
  Business OS overlay (fail-closed 503 for `/api/business-os` if it
  fails). This whole boot sequence is the "startup schema-convergence
  activity" visible in Render logs.

Since 2026-12-07 the Business OS overlay also installs table QR dine-in
(`infra/lib/tableScanDdl.js`, same DDL as
`prisma/migrations/20261207180000_table_qr_dine_in`):
`BusinessTable."scanToken"` (VARCHAR(64), nullable, unique index
`BusinessTable_scanToken_key`), `BusinessProfile."selfServiceDineIn"` and
`"acceptsReservations"` (BOOLEAN NOT NULL DEFAULT false), and
`DineInTab."openedVia"` (VARCHAR(20), nullable) with the CHECK
`ck_dineintab_opened_via`. Each step reads the catalogue first, so a converged
database takes no lock. No release step is added. Prisma selects every declared
column of these three tables, so the columns must exist before code that
declares them serves traffic.

Since 2026-12-07 the Business OS overlay also installs Presence
(`infra/lib/presenceDdl.js`, same DDL as
`prisma/migrations/20261207200000_presence`): `GlobalSettings."presenceEnabled"`
(BOOLEAN NOT NULL DEFAULT false, the rollout switch; it has no API writer)
and five new tables, `PresenceBeacon`, `PresenceChallenge`, `PresenceSession`,
`PresencePreference` and `PresenceEvent`, with the partial unique index
`PresenceBeacon_live_beaconKey_key` and the CHECKs `ck_presencebeacon_frame`,
`ck_presencesession_role` and `ck_presencesession_method`. Each step reads the
catalogue first, so a converged database takes no lock. No release step is
added. The Prisma client ignores `presenceEnabled` (`@ignore`), so
GlobalSettings reads keep working before the overlay has run; the server reads
the switch with raw SQL and treats a missing column as off. Switching Presence
on is a database change the owner makes
(`UPDATE "GlobalSettings" SET "presenceEnabled" = true`), after the app and
portal builds that use it are out.

Since 2026-12-08 the Business OS overlay also installs chat mute and archive
(`infra/lib/chatPreferenceDdl.js`, same DDL as
`prisma/migrations/20261208100000_chat_preferences`): one new table,
`ChatPreference` (unique indexes `ChatPreference_userId_friendshipId_key` and
`ChatPreference_userId_groupId_key`, index `ChatPreference_userId_idx`,
foreign keys to `User`, `Friendship` and `GroupChat` with ON DELETE CASCADE,
and the CHECK `ck_chatpreference_one_conversation`). Each foreign key reads the
catalogue first, so a converged database takes no lock. No release step and no
switch are added. Until the overlay has run, `GET /api/friends` and
`GET /api/group-chats` report every chat as not muted and not archived and
chat pushes are sent as before; only the two `PUT .../chat-preferences`
routes fail.

Two consequences of that split:

- An installer added ONLY to the release chain (e.g. a future
  `npm run release` addition) does NOT automatically provision the
  production database, because the release chain itself never runs.
  (The offered-categories installer of PR #366 is wired into BOTH paths:
  `npm run release` runs `infra/install-business-offered-categories-overlay.js`
  standalone, and `infra/autoRelease.js` calls its exported
  `installBusinessOfferedCategoriesOverlay(prisma)` at every boot.)
- The boot-time path is NOT equivalent to the full release chain: it is a
  SMALLER subset. In particular `infra/autoRelease.js` includes the
  Marketplace Discovery installer but does NOT run
  `infra/install-business-price-overlay.js` (nor r42 idempotency,
  payment-requests, e2ee, inventory-restock, reservation-capacity — the
  last three run at BUILD time instead). Anything the boot subset omits
  still needs the dashboard Build Command, the guarded provisioning
  workflows, or a plan upgrade.

**Verified live database target (2026-10-15 preflight, non-secret facts
only):** the service's `DATABASE_URL` points at the ORIGINAL production
Neon branch of project "Azaman DB" — host `ep-crimson-cell-ab81e3bp.eu-west-2.aws.neon.tech`,
database `neondb`, TLS — NOT the Azaman-New greenfield project
(`ep-floral-hat-…`). Do not assume a Neon branch identity from this
document's history alone: re-verify the target before any provisioning
decision, and never print credentials.

**Ordering invariant for future provisioning:** the full release chain
installs `install-business-price-overlay.js` BEFORE
`install-marketplace-discovery-overlay.js` (the discovery overlay is the
LAST step of the chain). The boot-time path inverts coverage — it carries
Discovery but NOT BusinessPrice. When provisioning by any other route
(dashboard Build Command or a guarded workflow), preserve the
BusinessPrice-before-Discovery order and never remove existing installers.
As of 2026-10-15 the inspected production branch ALREADY carries the
expected `BusinessPrice` schema and DB constraints but ZERO confirmed price
rows — a discovery feed served against it would be legitimately empty
until real business-confirmed prices exist.

**Dashboard Build Command note:** appending
`node infra/install-business-price-overlay.js` to the Build Command
(idempotent, additive-only, ~1s) remains a supported belt-and-braces step,
but it is NOT required for the Marketplace Discovery surface — deploying
current `main` provisions the discovery overlay at boot via autoRelease.

Long term the blueprint (`render.yaml`) already encodes
`preDeployCommand: npm run release`; once the service moves to a plan that
executes pre-deploy commands, that becomes the authoritative path again and
any duplicated installer steps are harmless replays.

**Until the dashboard change is applied**, the guarded workflow
`.github/workflows/provision-azaman-new-business-price.yml` is the supported
way to provision new overlay objects on the Azaman-New Neon database: it
requires typing `Azaman-New` as an explicit confirmation, fails closed
unless the connection resolves to exactly the Azaman-New direct Neon
endpoint (`ep-floral-hat-b9qwuuq0.c-7.eu-central-1.aws.neon.tech`) with
`current_database()` = `neondb` (checked read-only in preflight, before
apply, and in post-install verification), applies ONLY
`install-business-price-overlay.js`, and finishes with a read-only
verification of the full BusinessPrice contract.

**When it can be run:** GitHub only offers `workflow_dispatch` workflows
whose workflow file is present on the **default branch** — the runbook
manual path therefore becomes dispatchable only after the branch carrying
the workflow file is merged to main. Until then the dashboard Build Command
change above is the only way to provision the overlay. Do not attempt to
dispatch it from a non-default branch; the Actions UI will not list it.
See also `ops/azaman-new-neon-bootstrap` for the initial bootstrap workflow
(do not re-run it — it requires an EMPTY database).

## Marketplace Mix discovery surface (PR #349) — activation blockers

`infra/install-marketplace-discovery-overlay.js` provisions the Marketplace
Mix P1 surface: the `BusinessProfile."isPubliclyDiscoverable"` flag (§9 D-5),
`CatalogSection."taxonomy"` + the `CatalogSectionTaxonomy` mapping table with
its seed rows and deterministic name-match backfill (§4 D-2), and the §3.3
discovery indexes (built `CONCURRENTLY` — no write-blocking lock; a failed
concurrent build leaves an `indisvalid = false` index which the installer
detects, drops and rebuilds on the next run). The installer is wired into
`npm run release` AND boot `infra/autoRelease.js` (same exported function —
no subprocess divergence).

Since 2026-12-07 the same installer also adds the admin-set marketplace
banner flag, `BusinessProfile."isFeatured"` (BOOLEAN NOT NULL DEFAULT false)
and `BusinessProfile."featuredUntil"` (TIMESTAMP(3), nullable), with
`ADD COLUMN IF NOT EXISTS` (same DDL as
`prisma/migrations/20261207120000_business_profile_featured`). No release
step is added. Prisma selects every declared `BusinessProfile` column, so
these columns must exist before code that declares them serves traffic.

Since 2026-12-07 it also makes `BusinessProduct."priceUsdc"` nullable
(`ALTER COLUMN ... DROP NOT NULL`, run only while the catalogue still says
NOT NULL; same DDL as
`prisma/migrations/20261207140000_business_product_price_usdc_optional`), so a
product priced only in cedis keeps NULL there. No row changes and no scan.
Until it has run, creating a product with a cedi price and no USDC price fails
at the database (nothing is written). Rollback: an older version reads a NULL
`priceUsdc` as 0 on product lists and fails its USDC checkout for that item, so
once cedi-only products exist, roll forward rather than back.

Since 2026-12-24 it also adds `BusinessProduct."subcategory"` (nullable, with an
index), the browse columns of `CatalogSectionTaxonomy` (`parentId`, `icon`,
`pictureUrl`, `isOffered`; `infra/lib/subcategoryDdl.js`, same DDL as
`prisma/migrations/20261224235500_product_subcategory`) and the subcategories
people browse by (`infra/lib/taxonomyRows.js`). No product is given a subcategory:
shops choose, in the business portal. The columns must exist before code that
declares them serves traffic.

Since 2026-12-24 the same switch also opens the picture feed of Shop and Eat, the
carousel, "more like this" and saved things. They read tables of
`infra/install-app-schema-overlay.js` (`PictureInfo`, `ItemInterest`,
`ItemSignalBatch`, `ItemFigures`, `ItemPair`, `BrowseSession` and
`PrivacyChoice."personalFeed"`), and two background jobs fill the figures the feed
ranks by: `item-figures` (every 15 minutes) and `item-pairs` (daily, 04:11).
Both do nothing while the switch is off. After switching it on:
- the feed answers at once, in the general order, and is ranked from the first run
  of `item-figures` on (log line `[item-figures] refreshed`);
- the first run writes one row per product on sale, later runs only what changed.

`scripts/fill-picture-sizes.js` reads the size and colour of pictures uploaded
before that date. It is optional, run by hand, and never part of a release.
Switching off again is safe: the tables stay, and nothing else reads them.

**On the live Free-plan service the boot-time path IS the provisioning
path** (see the Free-plan section above — verified 2026-10-15): current
`main` includes this installer in `infra/autoRelease.js`, and
`autoRelease` runs at every process start. Deploying current `main`
therefore provisions the discovery surface automatically (additively,
non-fatally, in the background) against whatever database the service's
`DATABASE_URL` targets. No dashboard change is strictly required for the
schema. The activation gates remain:

1. **Deploy + post-deploy schema verification** (gate): deploy current
   `main` (manual deploy; auto-deploy stays off), then confirm in the boot
   logs that `[autoRelease] … discovery surface installed` appears, and
   verify the schema read-only: `pg_index` rows for
   `business_product_discovery`, `business_product_section_active`,
   `business_profile_eligible` all `indisvalid = true`, and the ten
   `CatalogSectionTaxonomy` seed rows (39 since 2026-12-24). **Do not guess which Neon branch
   is authoritative** — re-verify the live `DATABASE_URL` target first
   (see the Free-plan section) and do not dispatch any provisioning
   workflow from a non-default branch.
2. **Feature flag** (gate, off during deployment and verification):
   `AZM_MARKETPLACE_DISCOVERY_ENABLED=true` in the service environment.
   The route responds 404 until the flag is set — verify the flag-off 404
   BEFORE enabling, and run the live API smoke suite (200 envelope,
   cursor pagination, category + repeatable `taxonomy` filters, 422 on
   invalid chips, honest empty feed) immediately after.
3. **Real price data** (gate): the price-eligibility gate serves only
   products with a business-confirmed effective `BusinessPrice` GHS row.
   As of 2026-10-15 the production branch has ZERO confirmed rows, so
   the feed would be legitimately EMPTY even with everything else green.
   Do NOT seed prices via the installer or any automation path — real
   confirmed price data must come from business owners through the
   normal price-management flow. Do not enable the flag until genuine
   price data exists (or the owner explicitly accepts an empty feed as
   the interim state).
3. **Consumer** (sequencing, not a blocker): the P2 Mix UI PR swaps the
   frontend gateway composition for `GET /api/discovery/items` behind
   `MixCapability.crossStoreDiscovery` once this PR merges and the flag is on.

Local/CI databases converge via `test.yml` (installer runs after `db push`)
and the release chain; the manual paths above concern only the LIVE service.

## Receive/Request (FinancialOperation + PaymentRequest) provisioning

PR #332 (server-owned payment-request API) is merged on main, but the
Free-plan Render service never ran `npm run release`, and its boot-time
`autoRelease` path does not include the r42 or payment-requests installers —
so the two tables that API requires — `FinancialOperation` (r42
idempotency authority) and `PaymentRequest` (standalone request resource) —
were NOT provisioned by the deploy path and must be verified on the live
branch (the 2026-10-15 preflight showed the service's `DATABASE_URL` targets
the ORIGINAL production Neon branch, not Azaman-New — see the Free-plan
section) before any provisioning decision. Frontend PR #147 is blocked on
exactly this.

**Supported path until the dashboard change is applied:** the guarded
workflow `.github/workflows/provision-azaman-new-receive-request.yml`.

- **Exact scope:** applies ONLY the two reviewed, idempotent, additive
  installers — `infra/install-r42-idempotency-overlay.js` and
  `infra/install-payment-requests-overlay.js` (plus a Prisma client
  generation step the installers need). No `prisma db push`, no
  `migrate deploy`, no full release chain, no seeds, no unrelated
  installers.
- **Prerequisites:** the target must be the INITIALIZED Azaman-New Neon
  database — direct endpoint `ep-floral-hat-b9qwuuq0.c-7.eu-central-1.aws.neon.tech`
  (no pooler), `current_database()` = `neondb`, with `User`, `BusinessProfile`
  and `BusinessProduct` present (the PaymentRequest FKs reference `User`).
  All three jobs (preflight, apply, verify) assert the exact target
  read-only and fail closed on any mismatch. Requires typing `Azaman-New`
  as the confirmation input. Connection details are never printed.
- **Fail-closed conditions:** a populated legacy `IdempotencyKey` table.
  The r42 overlay retires that table by dropping it, and BOTH layers
  safeguard populated legacy data. The installer itself fails closed — its
  check-and-drop is one atomic lock-then-count block (ACCESS EXCLUSIVE on
  the legacy table before counting), so a table with any rows is refused
  with the table and every row left intact, and rows that legally appear
  between the preflight job and the apply job (a TOCTOU window across
  jobs) are waited out by the lock and refused the same way. The preflight
  refusal is defense-in-depth and the early, operator-facing guard: if
  the table exists with any rows, preflight refuses to proceed
  (export/migrate them first, empty the table, then re-dispatch). An
  absent or empty `IdempotencyKey` is safe: it is simply dropped/absent by
  design. A populated table cannot be destroyed by either layer. Post-install verification
  (read-only) asserts the full contract — every column, type and default,
  both primary keys, the User FKs with cascade, all indexes, the unique
  token-hash lookup, the §r42 byte-fidelity requirement that
  `FinancialOperation.responseBody` is TEXT (never JSONB), and the
  retirement of `IdempotencyKey`. A verification failure fails the
  workflow.
- **When it can be run:** GitHub only offers `workflow_dispatch` workflows
  whose workflow file is present on the **default branch** — this manual
  path becomes dispatchable only after the branch carrying the workflow
  file is merged to main. Do not attempt to dispatch it from a
  non-default branch; the Actions UI will not list it.
- **Automated checks:** `__tests__/receive-request-provisioning.pg.test.js`
  proves the same contract in CI — provisioning both tables from absent
  through the two installers, the empty-legacy retirement, the JSONB→TEXT
  byte-fidelity convergence, idempotent replay, and the live invariants
  (unique claim identity, User FK, unique token hash). The populated
  legacy refusal is exercised by dedicated PG proofs: a populated table
  is refused with every row intact, and a TOCTOU test deterministically
  reproduces the cross-job window (a row committed while the installer
  runs, coordinated through real `pg_locks` lock-state observation, no
  fixed delays) and proves the installer still fails closed.

Running this workflow provisions the missing tables only. It does NOT
deploy the API runtime, change Render settings, or by itself make the
deployed integration live — deploy the backend service normally
(`POST /api/payment-requests` ships with the code) after the tables exist.

## Production-required environment variables (fail-closed contracts)

- `ENCRYPTION_KEY` - 32-byte key (64 hex chars or 44-char base64) for the
  field-level AES-256-GCM encryption of KYC government identifiers
  (`services/crypto/fieldCipher.js`). With `NODE_ENV=production` and this key
  missing or invalid, live KYC REFUSES every verification and webhook before
  any provider I/O - a government ID number can never be persisted plaintext
  because of a misconfigured deploy. Local/test environments keep the
  fail-soft plaintext passthrough explicitly, and only outside production.
  Generate: `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`

## New environment variables to add on Render BEFORE deploying:

  SMART_ESCROW_FEE_PCT=0.005
  ESCROW_DRAFT_EXPIRY_HOURS=24
  ESCROW_FUNDED_EXPIRY_DAYS=30
