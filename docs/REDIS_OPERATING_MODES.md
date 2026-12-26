# Redis Operating Modes — Contract

Status: **ACTIVE** — Redis-off single-instance fallback is the intended
production operating mode as of 2026-09-17 (Upstash free-tier quota
exhaustion; `REDIS_URL` deliberately unset on the Render service).

PostgreSQL is the authoritative financial/state database in BOTH modes.
No money path reads or writes Redis — financial safety comes from
conditional updates, advisory locks, and ledger dedup keys in Postgres.

## Mode selection

The mode is decided once at boot by `src/lib/bullScheduler.js` `init()`:

| Condition | Mode |
|---|---|
| `SCHEDULER_SINGLE_INSTANCE=true` (whether or not `REDIS_URL` is set) | `single_instance_fallback` |
| `REDIS_URL` unset, no explicit opt-in | `disabled_no_scheduling` (nothing scheduled) |
| `REDIS_URL` set, flag not true, boot PING fails (5s gate) | `unavailable_no_scheduling`: nothing scheduled; the recovery probe is armed (first try after 30s, then every 5 min) and restores `distributed` when Redis answers |
| `REDIS_URL` set, flag not true, boot PING succeeds | `distributed` |

Updated 2026-12-06: the single-instance flag now wins over `REDIS_URL`.
A deployment that declares itself the only instance schedules in-process and
never opens a Redis connection for scheduling, while Redis (when set) keeps
serving the parts that need shared state (see "What still needs Redis"). This
is the intended production setup on one free instance: BullMQ's polling used
the whole Upstash free quota (500,000 commands) in about 35 hours on
1-2 Dec 2026.

Jobs registered before `init()` has decided the mode are recorded and
scheduled by `init()` once it has. (Updated 2026-12-01: this table said a
failed boot PING fell back to local scheduling, which stopped being true on
2026-11-17; and until 2026-12-01 a failed boot PING armed no probe, so one
slow PING left every job unscheduled until the next restart.)

The current mode is logged as ONE authoritative line at boot
(`[Scheduling] Mode: …`) and exposed to administrators via `GET /api/admin/system-health/details` → `scheduler`.

## REDIS OFF — single-instance contract

Supported for **exactly one backend instance**.

- Scheduler: in-process node-cron / setInterval (all workers, same cadence).
- Socket.IO: in-memory adapter — realtime events work, but do not cross
  processes.
- Rate limiting (HTTP + socket events): in-memory counters, per-instance.
- No distributed queue state exists at all.
- PostgreSQL remains authoritative for all financial state.
- A Render restart/spin-down **may delay** periodic work — it must never
  duplicate committed economic operations, and it does not: every worker
  re-derives due work from PG state on its next tick (conditional claims,
  upserts, or recompute-from-scratch patterns).

**What breaks with two instances (Redis OFF):**

- Every scheduled job fires once PER instance — economically safe (PG
  claims) but operationally noisy.
- Socket.IO realtime silently fails across instances.
- Rate-limit counters split per instance (effective limits double).
- Payment-failover health windows are per-process.

This mode is safe today because the Render service is single-instance
(`numInstances: 1`) on the free tier. If a second instance is ever added,
Redis must be enabled first.

## REDIS ON — distributed contract

Intended for **multiple backend instances**.

- BullMQ owns all scheduling: each tick fires on exactly one instance.
- Socket.IO Redis adapter fans events across instances.
- Shared rate-limit counters across instances.
- Redis outage behavior (hardened 2026-09-17):
  - ioredis reconnect backoff is bounded: 500ms floor, exponential,
    10s cap (the old ~100ms default floor produced the command storm).
  - Fatal error classes (Upstash `max requests limit`, OOM, auth) trip
    the scheduler circuit breaker immediately; 20 consecutive
    connection-class errors trip it on sustained failure.
  - On trip: ALL Bull workers/queues close and Redis hard-disconnects.
    Jobs stay registered but are NOT scheduled locally (no local fallback
    since 2026-11-17): with several replicas, each would run the same
    financial job. Nothing is scheduled until the recovery probe restores
    distributed mode.
  - While tripped, one recovery PING every 5 minutes; on success the
    scheduler restores distributed mode with the same exactly-once
    discipline. A quota-dead Upstash rejects commands, and rejected
    commands are not billed — probing costs nothing.

## What still needs Redis (production)

Nothing refuses to work without it any more. An in-process store is still never
used for a security decision in production: it would give each instance its own
budget, and a restart would clear lockouts.

App-unlock PIN and authenticator attempt budgets are counted in PostgreSQL when
`REDIS_URL` is unset (`services/attemptLimitStore.js`, table `AttemptLimit`):
five attempts in fifteen minutes, one SQL statement per attempt, counted before
the guess is compared. If `REDIS_URL` is set but cannot be used, or the database
cannot answer, the guess is refused with `APP_UNLOCK_STATE_UNAVAILABLE`.

Texted codes (phone verification) do not need it either.
Updated 2026-12-24: with `REDIS_URL` unset in production they are kept in
PostgreSQL (`services/smsCodeStore.js`, tables `SmsCode` and
`SmsCodeSendLimit`) with the same limits: codes stored only as keyed digests,
five minutes, one use, three attempts, 30 seconds between texts, five texts an
hour per number. Each decision is one SQL statement, so it holds for any number
of instances. Rows past use are deleted hourly. When `REDIS_URL` is set Redis
stays the store, and if it is set but cannot be used the server refuses with
`OTP_STORE_UNAVAILABLE` rather than changing store. If the database cannot
answer, the refusal is the same. Sending also needs a text provider and
`OTP_HASH_SECRET` (16 characters or more), which has no production default.

The daily ceilings on texted codes are counted in PostgreSQL in both modes, so
an emptied Redis does not lift them: 10 for one account, 8 to one number, 60
from one address and 1000 from the whole platform in 24 hours
(`SMS_CODES_PER_ACCOUNT_DAILY`, `SMS_CODES_PER_NUMBER_DAILY`,
`SMS_CODES_PER_ADDRESS_DAILY`, `SMS_CODES_DAILY_CAP`). Reaching one writes a log
line: a warning naming the ceiling, or an error for the platform's.

## Worker notes (Redis OFF)

The fallback wraps each tick in try/catch and never retries — worker
failures log once and wait for the next tick, so no in-process hot loop
is possible. Per-worker overlap safety is enforced by DB-level
idempotency for financial workers (advisory locks / conditional claims /
single-transaction settlements) and by explicit `_running` guards on the
workers whose ticks are read-then-act rather than claim-based
(`vaultWorker` — auto-rule deposits are a stale-read TOCTOU without the
guard; `savingsWorker` — duplicate reminder notifications). Workers that
are fully DB-idempotent (susu, auctions, escrow, payout, recon,
storefront-stake, trade) intentionally do NOT carry redundant guards.

## Cost context (why Redis is off on free tier)

BullMQ's idle overhead (per-worker polling, repeatable-job maintenance,
plus full fleet re-registration on every hibernation wake) exhausted the
Upstash free tier's 500,000 command/month quota in ~2.5 weeks with zero
real traffic. On a single instance the distributed-locking benefit is
moot, so Redis stays off until the deployment scales past one instance.
