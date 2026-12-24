// src/lib/bullScheduler.js
// =============================================================================
// AZAMAN — BullMQ Distributed Scheduler (Phase 2: Scalability & Security)
//
// Replaces per-process setInterval / node-cron workers with Redis-backed
// BullMQ repeatable jobs. When multiple server instances are running,
// BullMQ guarantees each scheduled tick fires on exactly ONE instance
// (distributed locking via Redis). This prevents duplicate trade
// processing, double withdrawals, etc. in a multi-instance deployment.
//
// ── Operating modes (explicit, single source of truth: this file) ───────────
//
//   DISTRIBUTED  — REDIS_URL is set, SCHEDULER_SINGLE_INSTANCE is not true,
//                  AND Redis answers a boot-time PING.
//                  BullMQ queues + workers own the cadence. Intended for
//                  multi-instance deployments.
//
//   SINGLE_INSTANCE_FALLBACK — SCHEDULER_SINGLE_INSTANCE=true, whether or not
//                  REDIS_URL is set: a deliberate, explicit single-instance
//                  deployment (Redis, if set, serves OTP, rate limits,
//                  sockets and caches, never scheduling). Only
//                  THIS mode schedules in-process (node-cron + setInterval).
//                  It is never entered as a consequence of a Redis failure.
//
//   UNAVAILABLE_NO_SCHEDULING — Redis was configured but is not answering
//                  (boot gate, breaker trip, or a failed recovery). NOTHING is
//                  scheduled locally: with N replicas that would run every
//                  financial job N times. Jobs stay registered, one PING probe
//                  every 5 minutes keeps trying, and a successful restore moves
//                  the whole fleet back to DISTRIBUTED.
//                  Correct for exactly ONE backend instance; all financial
//                  atomicity remains PostgreSQL-based (conditional updates,
//                  advisory locks, ledger dedup keys), so a crash/restart
//                  delays work at worst — it never duplicates committed
//                  economic operations. With two instances this mode
//                  double-fires ticks (economically safe via PG claims but
//                  operationally noisy) and splits Socket.IO fan-out —
//                  do NOT run Redis-off with more than one instance.
//
// ── Redis failure hardening (2026-09-17 incident) ────────────────────────────
//
//   The Upstash quota exhaustion proved two weaknesses:
//     1. ioredis' default retryStrategy (attempts × 100ms) reconnects at a
//        ~100ms floor forever — a command/reconnect storm.
//     2. `maxRetriesPerRequest: null` (required by BullMQ) means commands
//        QUEUE client-side instead of rejecting, so a dead Redis silently
//        stalls boot registration and leaves jobs unregistered.
//
//   Hardening applied here:
//     • retryStrategy with a 500ms floor, exponential growth, 10s cap —
//       worst case ~6 reconnect attempts/min/connection instead of ~600.
//     • Boot gate: ONE PING (5s timeout) before registering anything in
//       Bull mode. Redis dead at boot → nothing scheduled, zero partial Bull
//       state, zero orphaned repeatable jobs — and the recovery probe below
//       is armed exactly as after a runtime trip, with one early try
//       (30s) because a boot miss is usually a slow cold start, not an
//       outage. Until 2026-12-01 a boot miss armed nothing, so a single
//       slow PING left every job unscheduled until the next restart.
//     • Jobs registered before init() has decided the mode (server.js does
//       this while init() is still waiting on Redis) are recorded and
//       scheduled by init() once the mode is known — never dropped.
//     • Runtime circuit breaker: fatal error classes (Upstash quota
//       exhausted, OOM) trip immediately; 20 consecutive connection-class
//       errors trip sustained-failure. On trip: close ALL Bull workers and
//       queues, hard-disconnect Redis, re-register EVERY job in fallback
//       mode exactly once. Repeatable-job definitions left in Redis are
//       dormant (no workers poll them) and are deduped on later restore.
//     • Recovery probe: while tripped, one PING every 5 minutes (rejected
//       commands are not billed by Upstash; a healthy Redis is never
//       probed because the breaker is only armed while it is down). On a
//       successful probe the scheduler restores distributed mode via the
//       same exactly-once transition used by the breaker.
//     • Mode transitions are serialized by a single `_transitioning` lock;
//       every job ends up in exactly ONE mechanism (Bull queue+worker XOR
//       fallback timer) at any time.
//
// Usage (from src/workers/index.js):
//
//   const { getScheduler } = require('../lib/bullScheduler');
//   const scheduler = getScheduler();
//   await scheduler.init();           // picks the mode, logs ONE mode line
//   await scheduler.register('savings', '0 * * * *', async (job) => { ... });
//   await scheduler.closeAll();      // graceful shutdown
//
// Diagnostics: scheduler.getMode() → 'distributed' | 'single_instance_fallback'
// is surfaced through /health as `scheduler.mode`.
// =============================================================================

const logger = require('../config/logger');
const { createQueueClient } = require('./redisConnection');
const { createJobRuns } = require('../observability/jobRuns');

// ── Breaker / backoff constants (see hardening notes above) ──────────────────
const BOOT_PING_TIMEOUT_MS = 5_000;      // boot gate: one PING decides the mode
const ADD_TIMEOUT_MS = 10_000;           // queue.upsertJobScheduler must not hang boot forever
const SHUTDOWN_TIMEOUT_MS = 5_000;       // max wait for Bull close before hard disconnect
const RETRY_FLOOR_MS = 500;              // ioredis reconnect floor (default is ~100ms → storm)
const RETRY_CAP_MS = 10_000;             // reconnect cap — preserves recovery
const SUSTAINED_ERROR_TRIP = 20;         // consecutive connection-class errors → trip
const WORKER_ERROR_LOG_THROTTLE_MS = 60_000; // one error line per worker per minute
const RECOVERY_PROBE_INTERVAL_MS = 300_000;  // 1 PING / 5 min while breaker is open
const BOOT_RETRY_DELAY_MS = 30_000;          // after a missed boot gate: one early probe

// The one authoritative label per mode, for the `[Scheduling] Mode:` line.
const MODE_LABELS = Object.freeze({
    distributed: 'DISTRIBUTED',
    single_instance_fallback: 'SINGLE_INSTANCE_FALLBACK',
    unavailable_no_scheduling: 'UNAVAILABLE_NO_SCHEDULING',
    disabled_no_scheduling: 'DISABLED_NO_SCHEDULING',
});

// Errors that mean "Redis is unavailable for everything, now":
// quota exhausted / memory pressure / auth are never transient per-tick errors.
const FATAL_ERROR_RE = /max requests limit|OOM command not allowed|WRONGPASS|WRONGTYPE.*auth/i;
// Connection/infrastructure errors that count toward the sustained-failure
// breaker. Deliberately narrow: job HANDLER failures (e.g. Prisma validation
// errors) surface as BullMQ 'failed' events and never trip the breaker.
const CONNECTION_ERROR_RE = /ECONNREFUSED|ECONNRESET|ENOTFOUND|ETIMEDOUT|EHOSTUNREACH|EAI_AGAIN|Connection is closed|Socket closed|Stream isn't writeable|Loading READY|READONLY|UNCERTAIN_STATE/i;

const _withTimeout = (promise, ms, label) => {
    let timer;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
};

let _instance = null;

/**
 * BullScheduler — singleton that manages all BullMQ queues + repeatable jobs.
 * Falls back to in-process timers when Redis is unavailable.
 */
class BullScheduler {
    constructor() {
        this.queues = new Map();        // name → Queue
        this.workers = new Map();       // name → Worker
        this.fallbacks = new Map();     // name → { timer | cronJob }
        this.jobs = new Map();          // name → { cronExpr, handler, opts } — mode-independent registry
        this.runs = createJobRuns();    // what each job last did in this process (admin System page)
        this.redisConnection = null;
        this.useBull = false;
        this.mode = null;               // 'distributed' | 'single_instance_fallback' | null (pre-init)
        this.breakerTripped = false;
        this._transitioning = false;    // serializes exactly-once mode switches
        this._probeTimer = null;
        this._bootRetryTimer = null;
        this._closed = false;           // set by closeAll(); stops probes and restores in flight
        this._consecutiveErrors = 0;
        this._workerErrorLogAt = new Map(); // name → last logged error ts (throttle)
        // Instance-level knobs (env-overridable; tests shrink them). These bound
        // the worst-case latency of failure paths, never the semantics.
        this.addTimeoutMs = parseInt(process.env.SCHED_ADD_TIMEOUT_MS || '', 10) || ADD_TIMEOUT_MS;
        this.probeIntervalMs = parseInt(process.env.SCHED_PROBE_INTERVAL_MS || '', 10) || RECOVERY_PROBE_INTERVAL_MS;
        this.bootRetryMs = parseInt(process.env.SCHED_BOOT_RETRY_MS || '', 10) || BOOT_RETRY_DELAY_MS;
        this.sustainedErrorTrip = parseInt(process.env.SCHED_SUSTAINED_TRIP || '', 10) || SUSTAINED_ERROR_TRIP;
    }

    /**
     * Initialise. Called once at boot.
     * Decides the operating mode and logs exactly ONE authoritative mode line,
     * then schedules every job that was registered before the mode was known.
     */
    async init() {
        await this._decideMode();
        await this._schedulePending();
    }

    async _decideMode() {
        // An EXPLICIT, ENFORCED mode, never an inference. Local scheduling is
        // only correct when this process really is the only one; an instance
        // that merely lost its Redis config must not quietly become a second
        // scheduler running the same financial jobs.
        //
        // The flag wins over REDIS_URL. A deployment that declares itself the
        // only instance gains nothing from BullMQ (there is no second instance
        // to coordinate with), while BullMQ's per-queue polling costs a
        // continuous stream of Redis commands. Redis, when configured, stays
        // in use for what needs shared state (OTP codes, unlock attempt
        // budgets, rate limits, Socket.IO, caches); it is just not used here.
        if (String(process.env.SCHEDULER_SINGLE_INSTANCE || '').toLowerCase() === 'true') {
            this.mode = 'single_instance_fallback';
            this._logMode(process.env.REDIS_URL
                ? 'SCHEDULER_SINGLE_INSTANCE=true — in-process scheduling; REDIS_URL is set but NOT used for scheduling'
                : 'REDIS_URL unset + SCHEDULER_SINGLE_INSTANCE=true — explicit single-instance scheduling');
            return;
        }
        if (!process.env.REDIS_URL) {
            this.mode = 'disabled_no_scheduling';
            this._logMode('REDIS_URL unset and SCHEDULER_SINGLE_INSTANCE is not true — NO scheduling (fail closed)');
            return;
        }

        try {
            const { Queue, Worker } = require('bullmq');
            const Redis = require('ioredis');

            // Dedicated connection for BullMQ (separate from Socket.IO / rate limiter).
            // Built by the shared factory so the production transport-security
            // policy cannot be bypassed here (defect B): a plaintext redis:// in
            // production throws before any socket is opened, and rediss:// gets
            // explicit certificate verification.
            // Bounded, never-give-up backoff: 500ms floor → 10s cap, so an
            // outage costs ~6 attempts/min per connection instead of ~600.
            this.redisConnection = createQueueClient({ label: 'scheduler' });

            this._installBreakerHooks(this.redisConnection);

            // ── Boot gate ────────────────────────────────────────────────────
            // With maxRetriesPerRequest: null a dead Redis never rejects
            // commands — queue.upsertJobScheduler would hang boot forever and silently drop
            // every worker. ONE PING, bounded, decides the mode up front.
            await _withTimeout(this.redisConnection.ping(), BOOT_PING_TIMEOUT_MS, 'Redis boot PING');

            this.Queue = Queue;
            this.Worker = Worker;
            this.useBull = true;
            this.mode = 'distributed';
            const encrypted = String(process.env.REDIS_URL).toLowerCase().startsWith('rediss://');
            this._logMode(`Redis connected — BullMQ distributed scheduling (${encrypted ? 'TLS' : 'plain'})`);
        } catch (err) {
            // Clean wholesale fallback: no partial Bull state.
            await this._hardDisconnect();
            this.useBull = false;
            // Redis was CONFIGURED and did not answer. Falling back to local
            // scheduling here is exactly how N instances each become an
            // independent scheduler and run the same financial job N times. The
            // scheduler refuses to schedule until Redis answers again.
            this.mode = 'unavailable_no_scheduling';
            // ...and it must keep asking. A boot miss is most often a slow cold
            // start (a free instance with a busy event loop), not an outage, so
            // arm the same recovery probe a runtime trip arms, plus one early
            // try. A successful probe restores distributed mode for every
            // registered job through the same exactly-once transition.
            this.breakerTripped = true;
            this._startProbe();
            this._scheduleBootRetry();
            this._logMode(
                `Redis configured but unavailable at boot (${err.message}) — NO scheduling (fail closed) `
                + `until the recovery probe reaches Redis (first try in ${Math.round(this.bootRetryMs / 1000)}s)`
            );
        }
    }

    /**
     * Schedule every recorded job that is in no mechanism yet, by the same rule
     * as register(). Used once, right after init() has decided the mode.
     */
    async _schedulePending() {
        for (const name of [...this.jobs.keys()]) {
            if (this.queues.has(name) || this.fallbacks.has(name)) continue;
            await this._schedule(name);
        }
    }

    /**
     * One authoritative mode line per boot / transition. Never per-worker.
     */
    _logMode(reason) {
        const modeLabel = MODE_LABELS[this.mode] || String(this.mode).toUpperCase();
        logger.info(`[Scheduling] Mode: ${modeLabel} — ${reason}`);
    }

    /**
     * Current mode for /health diagnostics.
     */
    getMode() {
        return this.mode || 'uninitialized';
    }

    /** Every registered job with its last run in this process. Read-only. */
    getJobStatus() {
        const scheduling = this.mode === 'distributed' || this.mode === 'single_instance_fallback';
        return { mode: this.getMode(), scheduling, jobs: this.runs.list({ scheduling }) };
    }

    // ── Breaker plumbing ─────────────────────────────────────────────────────

    _installBreakerHooks(conn) {
        conn.on('error', (err) => this._onRedisError(err));
        conn.on('ready', () => { this._consecutiveErrors = 0; });
    }

    _onRedisError(err) {
        if (!this.useBull || this._transitioning) return;
        const msg = String(err?.message || err);
        this._consecutiveErrors += 1;

        if (FATAL_ERROR_RE.test(msg)) {
            this._trip('fatal Redis error class', msg).catch(() => {});
        } else if (this._consecutiveErrors >= this.sustainedErrorTrip) {
            this._trip(`${this._consecutiveErrors} consecutive Redis errors`, msg).catch(() => {});
        }
    }

    /**
     * Open the circuit: shut Bull down, run EVERY job on in-process fallback.
     * Serialized + idempotent — tripping twice is a no-op.
     */
    async _trip(reason, detail) {
        if (this._transitioning || !this.useBull) return;
        this._transitioning = true;
        try {
            this.breakerTripped = true;
            this._startProbe();
            logger.error(`[BullScheduler] Circuit breaker OPEN (${reason}: ${detail}) — NO scheduling until Redis recovers (no local fallback)`);
            await this._shutdownBull();
            this.useBull = false;
            // NO local fallback here. A tripped breaker means Redis stopped
            // answering; in a multi-replica deployment every replica would trip at
            // roughly the same moment and then each run the same financial job.
            // Jobs stay registered and resume when the probe restores Bull.
            this.mode = 'unavailable_no_scheduling';
            logger.info(
                `[BullScheduler] ${this.jobs.size} job(s) NOT scheduled while Redis is unavailable — `
                + 'distributed scheduling disabled until Redis recovers (no local fallback)'
            );
        } finally {
            this._transitioning = false;
        }
    }

    /**
     * Close all BullMQ workers/queues, then hard-disconnect Redis.
     * Workers are closed FIRST and awaited (bounded) so in-flight jobs finish;
     * the hard disconnect then drops any client-side queued commands so a
     * dead Redis cannot hold lingering sockets open.
     */
    async _shutdownBull() {
        const workerCloses = [];
        for (const [, worker] of this.workers) workerCloses.push(worker.close().catch(() => {}));
        await _withTimeout(Promise.allSettled(workerCloses), SHUTDOWN_TIMEOUT_MS, 'worker close').catch(() => {});
        const queueCloses = [];
        for (const [, queue] of this.queues) queueCloses.push(queue.close().catch(() => {}));
        await _withTimeout(Promise.allSettled(queueCloses), SHUTDOWN_TIMEOUT_MS, 'queue close').catch(() => {});
        this.workers.clear();
        this.queues.clear();
        this._workerErrorLogAt.clear();
        await this._hardDisconnect();
    }

    async _hardDisconnect() {
        if (this.redisConnection) {
            try { this.redisConnection.disconnect(); } catch (_) { /* already gone */ }
            this.redisConnection = null;
        }
    }

    // ── Recovery probe ───────────────────────────────────────────────────────

    _startProbe() {
        if (this._probeTimer) return;
        this._probeTimer = setInterval(() => { this._probeTick().catch(() => {}); }, this.probeIntervalMs);
        this._probeTimer.unref?.();
        logger.info(`[BullScheduler] Recovery probe armed — 1 PING every ${Math.round(this.probeIntervalMs / 60000)} min until Redis answers`);
    }

    /** One early probe after a missed boot gate, ahead of the 5-minute cadence. */
    _scheduleBootRetry() {
        if (this._bootRetryTimer) return;
        this._bootRetryTimer = setTimeout(() => {
            this._bootRetryTimer = null;
            this._probeTick().catch(() => {});
        }, this.bootRetryMs);
        this._bootRetryTimer.unref?.();
    }

    async _stopProbe() {
        if (this._probeTimer) { clearInterval(this._probeTimer); this._probeTimer = null; }
        if (this._bootRetryTimer) { clearTimeout(this._bootRetryTimer); this._bootRetryTimer = null; }
    }

    /**
     * One bounded PING on a throwaway connection. Rejected commands are not
     * billed by Upstash, so probing a quota-dead Redis costs nothing.
     */
    async _probeTick() {
        if (this._closed || this._transitioning || !this.breakerTripped || !process.env.REDIS_URL) return;
        let probe = null;
        try {
            // Same validated factory as every other scheduler connection: a
            // production plaintext URL must fail here too, not only at boot.
            probe = createQueueClient({
                label: 'scheduler-probe',
                overrides: {
                    lazyConnect: true,
                    maxRetriesPerRequest: 1,
                    retryStrategy: () => 60_000, // probe owns its retries; never auto-loop
                },
            });
            probe.on('error', () => {}); // silence — failure is the normal path
            await _withTimeout(probe.connect().then(() => probe.ping()), BOOT_PING_TIMEOUT_MS, 'Redis probe');
            await this._restoreBull();
        } catch (_) {
            // still down — stay in fallback, probe fires again
        } finally {
            if (probe) { try { probe.disconnect(); } catch (_) {} }
        }
    }

    /**
     * Redis answered — restore distributed mode with the same exactly-once
     * discipline: fallbacks closed first, then Bull registration. On any
     * failure we land back in fallback with every job still scheduled.
     */
    async _restoreBull() {
        // Only from a tripped breaker: a second, overlapping probe must not
        // restore again over a restore that already succeeded (it would replace
        // and leak the live connection).
        if (this._closed || this._transitioning || !this.breakerTripped) return;
        this._transitioning = true;
        try {
            const { Queue, Worker } = require('bullmq');
            // The restore ping goes through the same validated factory as every
            // other path (defect B), and is ALWAYS closed — the previous version
            // leaked one socket per failed recovery because the ping could throw
            // before conn.disconnect().
            let restorePing = null;
            try {
                restorePing = createQueueClient({ label: 'scheduler-restore-ping' });
                await _withTimeout(restorePing.ping(), BOOT_PING_TIMEOUT_MS, 'Redis restore PING');
            } finally {
                if (restorePing) { try { restorePing.disconnect(); } catch (_) { /* already gone */ } }
            }
            // closeAll() ran while this restore was waiting on Redis: stay shut.
            if (this._closed) return;

            // Close every fallback timer FIRST — a job must never tick through
            // both mechanisms at once.
            this._shutdownFallbacks();

            this.redisConnection = createQueueClient({ label: 'scheduler-restored' });
            this._installBreakerHooks(this.redisConnection);
            this.Queue = Queue;
            this.Worker = Worker;

            for (const [name, job] of this.jobs) {
                if (!this.queues.has(name)) {
                    await _withTimeout(this._registerBull(name, job.cronExpr, job.handler), this.addTimeoutMs, `queue.upsertJobScheduler ${name}`);
                }
            }
            this.useBull = true;
            this.mode = 'distributed';
            this.breakerTripped = false;
            this._consecutiveErrors = 0;
            await this._stopProbe();
            this._logMode(`Redis recovered — BullMQ restored for ${this.queues.size}/${this.jobs.size} jobs`);
        } catch (err) {
            // ── DEFECT A (2026-11-17) ────────────────────────────────────────
            // This catch used to call _registerFallback() for every job after
            // setting mode='unavailable_no_scheduling'. That bypassed the
            // enforcement point in register() entirely: a partial Bull
            // registration failure (say the 2nd of 6 jobs) turned EVERY replica
            // into an independent scheduler running the same financial jobs.
            // A failed recovery now schedules NOTHING locally unless local
            // scheduling is the explicitly selected mode. Jobs stay in the
            // registry, the breaker stays armed and the probe keeps retrying,
            // so a transient fault still converges to distributed mode.
            await this._shutdownBull().catch(() => {});
            this.useBull = false;
            this.mode = 'unavailable_no_scheduling';
            this.breakerTripped = true;             // keep the probe armed
            const rearmed = this._armFallbacksForAllJobs(`Bull restore failed: ${err.message}`);
            if (rearmed === 0) {
                logger.warn(
                    `[BullScheduler] Redis recovery incomplete (${err.message}) — NO scheduling, `
                    + `${this.jobs.size} job(s) stay registered and unscheduled until a later restore succeeds`
                );
            }
        } finally {
            this._transitioning = false;
        }
    }

    /**
     * Register a scheduled job. The job is recorded in the mode-independent
     * registry FIRST, so a mode switch (breaker trip / restore) can always
     * re-register it in the other mechanism without the original call site.
     *
     * Registration guarantee: a job ends up in EXACTLY ONE mechanism — a
     * Bull registration failure trips the breaker and lands the whole fleet
     * in fallback (consistent single mode), and a fallback registration
     * failure is a hard boot error (neither mode can schedule it → crash
     * startup rather than silently omit a worker).
     */
    async register(name, cronExpr, handler, opts = {}) {
        // Every mechanism runs the tracked handler, so its last run is known in any mode.
        this.jobs.set(name, { cronExpr, handler: this.runs.track(name, cronExpr, handler), opts });

        // Before init() has chosen a mode there is nothing to schedule WITH.
        // The job is recorded, and init() schedules it once the mode is known.
        if (this.mode === null) {
            logger.info({ job: name }, `[BullScheduler] "${name}" recorded before init() — scheduled once the mode is decided`);
            return;
        }
        await this._schedule(name);
    }

    /** Put one recorded job into the current mode's mechanism, or refuse it. */
    async _schedule(name) {
        // A mode switch is in progress. A trip has already taken its list of
        // workers to close, so a Queue/Worker built now would be dropped from
        // the maps unclosed and keep polling outside the scheduler. The job is
        // recorded; the transition places it (a trip leaves it for the restore,
        // and a restore walks the live registry).
        if (this._transitioning) return;
        const { cronExpr, handler, opts } = this.jobs.get(name);

        if (this.useBull) {
            try {
                await _withTimeout(this._registerBull(name, cronExpr, handler), this.addTimeoutMs, `queue.upsertJobScheduler ${name}`);
                return;
            } catch (err) {
                // Mid-boot Bull failure (or a breaker trip racing us): demote
                // the whole fleet to fallback so no job sits in mixed modes.
                await this._trip(`Bull registration failed for "${name}"`, err.message);
            }
        }

        if (!this.useBull && !this.fallbacks.has(name)) {
            // ENFORCEMENT POINT. Local scheduling is only legal in the explicit
            // single-instance mode. In 'disabled_no_scheduling' or
            // 'unavailable_no_scheduling' the job stays registered but is never
            // scheduled here: a replica that merely lost Redis must not become an
            // independent scheduler and run the same financial job again.
            // The predicate is a method, not an inline comparison, because the
            // recovery failure path must consult the SAME rule (defect A).
            if (!this._localSchedulingEligible()) {
                this._refusedLocalScheduling = (this._refusedLocalScheduling || 0) + 1;
                logger.error(
                    { job: name, mode: this.mode },
                    `[BullScheduler] NOT scheduling "${name}" locally: mode=${this.mode}. `
                    + 'Set REDIS_URL (distributed) or SCHEDULER_SINGLE_INSTANCE=true (explicit single instance).'
                );
                return;
            }
            try {
                this._registerFallback(name, cronExpr, handler, opts);
            } catch (err) {
                // Neither mode can schedule this job — that must never be
                // silent. Crash the boot (README documents the contract).
                logger.error({ err: err.message, job: name }, `[BullScheduler] FATAL: cannot schedule "${name}" in any mode`);
                throw err;
            }
        }
    }

    /**
     * THE rule for local scheduling. Single source of truth.
     *
     * Local (in-process) scheduling is correct for exactly ONE instance and is
     * therefore only legal when the deployment EXPLICITLY asked for it. A
     * replica that merely lost Redis (boot failure, breaker trip, failed
     * recovery) must never schedule financial jobs itself — with N replicas
     * that is the same job running N times.
     */
    _localSchedulingEligible() {
        return this.mode === 'single_instance_fallback';
    }

    /**
     * Re-arm local timers for every registered job — used ONLY by the explicit
     * single-instance mode after a failed Bull restore, so a deliberate
     * single-instance deployment keeps running while Redis is unhealthy.
     *
     * Interval jobs fire once immediately on registration by design (see
     * _registerFallback), so this is only ever called where local scheduling is
     * already the sanctioned mode.
     */
    _armFallbacksForAllJobs(reason) {
        if (!this._localSchedulingEligible()) return 0;
        let armed = 0;
        for (const [name, job] of this.jobs) {
            if (this.fallbacks.has(name)) continue;
            // fireImmediately:false — this is a RE-arm after a failed restore,
            // not the first registration. Interval jobs run once immediately on
            // first registration by design, so re-arming with the default would
            // execute every financial interval job again on EVERY failed probe
            // (one every 5 minutes), turning an outage into an execution storm
            // that has nothing to do with the job's own cadence.
            this._registerFallback(name, job.cronExpr, job.handler, { ...job.opts, fireImmediately: false });
            armed += 1;
        }
        if (armed > 0) {
            logger.warn(
                `[BullScheduler] ${armed} job(s) re-armed on in-process fallback (${reason}). `
                + 'Legal ONLY because SCHEDULER_SINGLE_INSTANCE selected this mode for a single instance.'
            );
        }
        return armed;
    }

    /**
     * BullMQ registration — creates a Queue + Worker, adds a repeatable job.
     */
    async _registerBull(name, cronExpr, handler) {
        const connection = this.redisConnection;

        // One queue per job type (shared name for queue + worker)
        const queue = new this.Queue(name, { connection });
        this.queues.set(name, queue);

        const worker = new this.Worker(name, async (job) => {
            try {
                await handler(job);
            } catch (err) {
                logger.error({ err: err.message, job: name }, `[BullScheduler] Job ${name} failed`);
                throw err; // let BullMQ handle retries
            }
        }, {
            connection,
            // Only one concurrent job per worker — scheduled ticks are serial
            concurrency: 1,
        });

        worker.on('error', (err) => this._onWorkerError(name, err));
        this.workers.set(name, worker);

        // Determine if cronExpr is a cron pattern or a millisecond interval
        const isCronPattern = /[^\d]/.test(cronExpr) && cronExpr.includes(' ');

        // Interval schedulers otherwise fire immediately on first registration.
        // Keep the previous next-boundary behaviour across process restarts.
        const every = Number(cronExpr);
        const cadence = isCronPattern
            ? { pattern: cronExpr }
            : { every, startDate: (Math.floor(Date.now() / every) + 1) * every };

        // A stable scheduler ID lets every instance register the same job
        // after a restart or a Redis recovery without adding a second timer.
        // The caller bounds registration time even if the connection stalls.
        const schedulerId = `${name}-repeat`;
        const addPromise = queue.upsertJobScheduler(schedulerId, cadence, {
            name: schedulerId,
            data: {},
            opts: { removeOnComplete: 10, removeOnFail: 50 },
        });
        addPromise.catch(() => {}); // outcome is owned by register()'s timeout
        await addPromise;
        logger.info(`[BullScheduler] Registered "${name}" ${isCronPattern ? `on cron: ${cronExpr}` : `every ${parseInt(cronExpr, 10)}ms`} (distributed)`);
    }

    /**
     * Worker-level errors: throttle the log (the quota incident produced
     * ~100 lines/sec), and classify for the breaker. Only connection/infra
     * error classes count — job handler failures never trip it.
     */
    _onWorkerError(name, err) {
        const msg = String(err?.message || err);
        const now = Date.now();
        const last = this._workerErrorLogAt.get(name) || 0;
        if (now - last > WORKER_ERROR_LOG_THROTTLE_MS) {
            this._workerErrorLogAt.set(name, now);
            logger.error({ err: msg, worker: name }, `[BullScheduler] Worker ${name} error`);
        }
        if (FATAL_ERROR_RE.test(msg) || CONNECTION_ERROR_RE.test(msg)) {
            this._onRedisError(err);
        }
    }

    /**
     * Fallback registration — uses node-cron for cron patterns, setInterval
     * for numeric intervals. Identical to the pre-BullMQ behavior.
     */
    _registerFallback(name, cronExpr, handler, opts = {}) {
        // opts.fireImmediately === false suppresses the one-off immediate run
        // that interval jobs otherwise perform when (re)registered.
        const isCronPattern = /[^\d]/.test(cronExpr) && cronExpr.includes(' ');

        const wrappedHandler = async () => {
            try {
                await handler({});
            } catch (err) {
                logger.error({ err: err.message, worker: name }, `[BullScheduler:fallback] ${name} failed`);
            }
        };

        if (isCronPattern) {
            const cron = require('node-cron');
            const cronJob = cron.schedule(cronExpr, wrappedHandler);
            this.fallbacks.set(name, { type: 'cron', cronJob });
            logger.info(`[BullScheduler:fallback] Registered "${name}" on cron: ${cronExpr}`);
        } else {
            const intervalMs = opts.fallbackIntervalMs || parseInt(cronExpr, 10);
            // First registration fires once immediately, then on interval
            // (matches the pre-BullMQ worker behaviour). A RE-arm passes
            // fireImmediately:false so recoveries never manufacture extra runs.
            if (opts.fireImmediately !== false) wrappedHandler();
            const timer = setInterval(wrappedHandler, intervalMs);
            timer.unref?.();
            this.fallbacks.set(name, { type: 'interval', timer });
            logger.info(`[BullScheduler:fallback] Registered "${name}" every ${intervalMs}ms`);
        }
    }

    _shutdownFallbacks() {
        for (const [, fb] of this.fallbacks) {
            if (fb.type === 'cron') fb.cronJob.stop();
            else if (fb.type === 'interval') clearInterval(fb.timer);
        }
        this.fallbacks.clear();
    }

    /**
     * Manually trigger a job (useful for testing / admin endpoints).
     */
    async triggerNow(name) {
        if (this.useBull) {
            const queue = this.queues.get(name);
            if (queue) {
                await queue.add(`${name}-manual`, { manual: true });
                logger.info(`[BullScheduler] Manually triggered "${name}"`);
            }
        }
    }

    /**
     * Graceful shutdown — close all workers and queues in whichever mode is active.
     */
    async closeAll() {
        logger.info('[BullScheduler] Shutting down...');
        this._closed = true;   // a probe or restore already in flight must not bring Bull back
        await this._stopProbe();
        this._shutdownFallbacks();
        if (!this.useBull) return;
        await this._shutdownBull();
        logger.info('[BullScheduler] Shutdown complete');
    }
}

/**
 * Get the singleton scheduler instance.
 */
function getScheduler() {
    if (!_instance) {
        _instance = new BullScheduler();
    }
    return _instance;
}

module.exports = { BullScheduler, getScheduler };
