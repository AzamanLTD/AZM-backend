# Deployment prerequisites and environment contract

This is the contract a deployment must satisfy before the service is considered
ready. It is the same contract `make test-full` exercises locally.

## Runtime

- **Node.js 24.x** (`package.json` engines, `.nvmrc`). The Docker image pins
  `node:24-bookworm-slim`.
- **PostgreSQL 15** major. Production is a managed Neon branch; the test stack
  runs `postgres:15` in Docker.
- **Redis** optional. When `REDIS_REQUIRED=1`, readiness is gated by it.

## Required environment

| variable | required | contract |
|---|---|---|
| `DATABASE_URL` | yes | `postgres://` URL. The release chain refuses a target it cannot identify unless `AZM_RELEASE_TARGET_POLICY` declares it disposable. |
| `NODE_ENV` | yes | `production` in production. |
| `PORT` | no | Defaults to the platform value; the image exposes 10000. |
| `ENCRYPTION_KEY` | production | 32-byte key (64 hex or 44-char base64). Field-level AES-256-GCM for KYC identifiers and standalone payment-request share tokens. Without it, KYC refuses and LINK requests return 503. |
| `PUBLIC_APP_URL` | production | Canonical https **origin only** (no path/query/fragment) used to mint share URLs. Never derived from the Host header. |
| `BUSINESS_PORTAL_URL`, `ADMIN_PORTAL_URL` | no | The https **origin** of each portal, used for the password reset links it asks for. Never derived from the request. Without it that portal offers no reset by email. |
| `RESEND_API_KEY`, `EMAIL_FROM` | no | Sends email through Resend. `EMAIL_FROM` must be an address on a domain verified there. Without a key no email is sent and no reset by email is offered. |
| `CORS_ORIGINS` | production | Exact deployed origins; never a wildcard in production. |
| `REDIS_URL` | no | Connection string for the shared Redis layer. TLS is decided by the shared policy, not by sniffing the scheme. |
| `SCHEDULER_SINGLE_INSTANCE` | yes on one instance | `true` runs scheduled jobs in-process and keeps BullMQ off Redis even when `REDIS_URL` is set. Required on a single instance; without it and without Redis, nothing is scheduled. See `docs/REDIS_OPERATING_MODES.md`. |
| `REDIS_REQUIRED` | no | `1` makes `/readyz` require a configured Redis adapter with its publisher and subscriber both ready. Unset means a Redis outage degrades features but does not remove the fleet. |
| `LEGACY_HEALTH_VERSION_GATE` | no | Only `true` includes the app update policy on a successful `/health` response for older clients. Defaults to off. |
| `STEP_UP_ENFORCEMENT` | no | `off` unless action-bound step-up is being rolled out. Gates are no-ops while off. |
| `AZM_RELEASE_TARGET_POLICY` | release only | `disposable-postgres` on a disposable test target. Production runs the approved release path. |
| `RENDER`, `RENDER_SERVICE_ID`, `RENDER_GIT_BRANCH`, `RENDER_GIT_COMMIT` | platform | **Identity signals, not authorization.** The release chain requires a signed deployment authorization; a forged environment tuple is refused (proved in `__tests__/release-target-guard-adversarial.test.js`). |

## Database identities (separate privileges)

| identity | privileges | used by |
|---|---|---|
| migration / overlay | DDL on the schema | the approved release chain only (`npm run release`) |
| application runtime | no unrestricted DDL | the API process |
| provider reconciler | minimal read + witness insert | reconciliation workers |
| operator activation | `EXECUTE` on the activation function only | the operator activation path |

The runtime identity must never be able to `SET ROLE` to the owner of the
authority table, write the activation record, or invoke the activation function.
`src/services/authorityActivationEnforcement.js` proves this at runtime from the
PostgreSQL catalogs and returns UNKNOWN when it cannot.

## Health endpoints

- `GET /healthz` returns 200 and status `ok` while the process runs. It reads no dependencies.
- `GET /readyz` returns 200 and status `ready` when the database answers and any required Redis connections are ready. A failed check returns 503 and status `not_ready`.
- `GET /health` returns 200 and status `healthy` when the database answers. Otherwise it returns 503 and status `unhealthy`. Monitor the HTTP status.
- `GET /app-version` returns only `versionGate` for clients before sign-in. The policy contains `minVersion`, `updateUrl` and `message`. A missing policy returns 200 with a null gate. A failed read returns 503 with a null gate.
- `GET /api/admin/system-health/details` — administrators with `system.view`:
  workers, scheduler mode, counts and what the last release did.

Older app releases read the update policy from `/health` and allow startup when
the field is missing. If they still need update prompts during rollout, the
owner can enable `LEGACY_HEALTH_VERSION_GATE=true` until those clients retire.
A failed legacy policy lookup returns a null gate and leaves the probe healthy.

The public contact at `/.well-known/security.txt` expires on 30 November 2027
at 00:00 UTC. Confirm the address and renew the expiry before then.

## Reproducible test stack

```bash
make test-full        # postgres + redis, release chain, full suite
make test-full-tls    # adds the TLS-only Redis listener
make docker-build     # builds the multi-stage API image
```

`make test-full` boots disposable services, bootstraps the greenfield baseline
exactly as CI does, runs the **real** release chain (every installer, in
`package.json` order) under the release target guard, runs the full suite
serially, and tears everything down. It does not replace the release chain with
`prisma db push`; db push only establishes the greenfield baseline.

## Operations checks after the release

The public probes intentionally omit dependency, version and worker information.
Use the authenticated System page for details. Before moving clients off the
legacy health field, confirm that the installed release reads the policy at
`/app-version`. A policy is client guidance. Server permissions must still
be checked for every protected operation.

A super administrator can open Recent requests in System. This is a sample
from the serving process, with room for 50 issues and 30 other requests for
up to 15 minutes. It can change on restart or between replicas. It excludes
probes, the request viewer and routine System polling. Slow or failed
overview and queue reads appear under System overview and Admin queues.
Those two entries have no address. No request content, raw path, query
string, credential, or client correlation header is part of this feed.
The duration threshold for a slow response is 1.5 seconds. A rejected request
or a slow response does not by itself identify a malicious client.

The server takes the address from Express using its configured proxy hop
count. Verify the proxy chain before relying on the value. A network address
can be shared. Opening an address requires the effective SUPER_ADMIN role,
the system.view right and a successful VIEW_REQUEST_ADDRESS audit entry.
The audit records the administrator and event identifier without copying
the address. Longer-term account activity has its own retention policy.

The five-per-minute sign-in allowance applies before JSON decoding on the
credential routes. Refresh and restore keep their existing session allowance.
When testing, use the isolated route tests with mocked dependencies.
