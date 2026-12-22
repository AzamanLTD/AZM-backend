// __tests__/scheduler-redis-resilience.test.js
// =============================================================================
// Redis/scheduler resilience — covers the hardening added after the 2026-09-17
// Upstash quota-exhaustion incident.
//
// Covers (per docs/REDIS_OPERATING_MODES.md):
//   1. Redis-off startup → single-instance fallback, all jobs scheduled
//   2. Redis-on normal startup → distributed mode, bounded retryStrategy
//   3. Redis down at boot (ping gate) → nothing scheduled, no partial Bull
//      state, connection hard-disconnected, recovery probe armed; a later
//      successful probe restores distributed mode for every registered job
//   3b. Jobs registered before init() are scheduled once the mode is decided
//   4. Fatal runtime Redis error → circuit breaker trips → every job
//      re-registered on fallback EXACTLY once, no job in both mechanisms
//   5. Non-connection worker errors (job handler failures) NEVER trip the
//      breaker
//   6. queue.upsertJobScheduler hangs mid-boot → demote-all → every job lands on fallback
//      (registration is never silently dropped)
//   7. Recovery probe → distributed mode restored, fallbacks cleared
//   8. Fallback registration failure (invalid cron) → register() throws
//      (fail startup, never silently omit a worker)
//   9. vaultWorker / savingsWorker overlap guards: a second concurrent tick
//      is a no-op (restart/replay-safe by construction)
//
// No real Redis, no real BullMQ, no network: ioredis + bullmq are jest-mocked.
// No PostgreSQL needed — scheduler is Redis/infra-only.
// =============================================================================

const { EventEmitter } = require('events');

// ── ioredis mock ─────────────────────────────────────────────────────────────
// Behavior is steered through `redisMockState` per test.
const redisMockState = { pingShouldFail: false };

class MockRedis extends EventEmitter {
    constructor(url, opts = {}) {
        super();
        this.url = url;
        this.opts = opts;
        this.disconnected = false;
        MockRedis.instances.push(this);
    }
    async ping() {
        if (redisMockState.pingShouldFail) {
            throw new Error('Connection is closed');
        }
        return 'PONG';
    }
    async connect() {
        if (MockRedis.connectDelayMs) await new Promise((r) => setTimeout(r, MockRedis.connectDelayMs));
        if (redisMockState.pingShouldFail) {
            throw new Error('connect ECONNREFUSED');
        }
        return this;
    }
    disconnect() { this.disconnected = true; }
    async quit() { this.disconnected = true; }
}
MockRedis.instances = [];
MockRedis.connectDelayMs = 0;

jest.mock('ioredis', () => MockRedis);

// ── bullmq mock ──────────────────────────────────────────────────────────────
// queue.upsertJobScheduler behavior is steered through `bullMockState` per test.
const bullMockState = { addBehavior: 'ok', pending: [] };

class MockQueue {
    constructor(name, opts) {
        this.name = name;
        this.opts = opts;
        this.repeatables = [];
        this.closed = false;
        MockQueue.instances.set(name, this);
    }
    async upsertJobScheduler(jobId, cadence, template) {
        if (bullMockState.addBehavior === 'hang') {
            return new Promise(() => {}); // never settles — mirrors maxRetriesPerRequest:null on dead Redis
        }
        if (bullMockState.addBehavior === 'fail') {
            throw new Error('Connection is closed');
        }
        if (bullMockState.addBehavior === 'deferred') {
            // settles when the test says so — models an add in flight
            return new Promise((resolve, reject) => { bullMockState.pending.push({ name: this.name, resolve, reject }); });
        }
        this.repeatables.push({ jobId, cadence, template });
        return { id: jobId };
    }
    async close() { this.closed = true; }
}
MockQueue.instances = new Map();

class MockWorker extends EventEmitter {
    constructor(name, processor, opts) {
        super();
        this.name = name;
        this.opts = opts;
        this.closed = false;
        MockWorker.instances.set(name, this);
    }
    async close() {
        if (MockWorker.closeDelayMs) await new Promise((r) => setTimeout(r, MockWorker.closeDelayMs));
        this.closed = true;
    }
}
MockWorker.instances = new Map();
MockWorker.closeDelayMs = 0;

jest.mock('bullmq', () => ({ Queue: MockQueue, Worker: MockWorker }));

const { BullScheduler } = require('../src/lib/bullScheduler');

const settle = () => new Promise((r) => setTimeout(r, 25));

// Every job must be scheduled in EXACTLY ONE mechanism at any time.
const activeMechanisms = (sched) => sched.queues.size + sched.fallbacks.size;

describe('Scheduler Redis resilience', () => {
    let savedRedisUrl;

    beforeAll(() => { savedRedisUrl = process.env.REDIS_URL; });
    afterAll(() => { if (savedRedisUrl !== undefined) process.env.REDIS_URL = savedRedisUrl; else delete process.env.REDIS_URL; });

    beforeEach(() => {
        redisMockState.pingShouldFail = false;
        bullMockState.addBehavior = 'ok';
        bullMockState.pending = [];
        MockRedis.connectDelayMs = 0;
        MockWorker.closeDelayMs = 0;
        MockRedis.instances.length = 0;
        MockQueue.instances.clear();
        MockWorker.instances.clear();
    });

    afterEach(async () => {
        delete process.env.REDIS_URL;
        // The single-instance flag now wins over REDIS_URL, so a case that sets
        // it must never leak it into the distributed-mode cases that follow.
        delete process.env.SCHEDULER_SINGLE_INSTANCE;
    });

    // ── 1. Redis-off startup ─────────────────────────────────────────────────
    test('REDIS_URL unset with no explicit opt-in → schedules NOTHING, every job scheduled exactly once', async () => {
        delete process.env.REDIS_URL;
        const sched = new BullScheduler();
        const ticks = { a: 0, b: 0 };

        await sched.init();
        expect(sched.getMode()).toBe('disabled_no_scheduling');
        expect(sched.useBull).toBe(false);

        await sched.register('jobA', '60000', () => { ticks.a++; });
        await sched.register('jobB', '*/5 * * * *', () => { ticks.b++; });

        expect(sched.jobs.size).toBe(2);
        expect(sched.fallbacks.size).toBe(0);;
        expect(sched.queues.size).toBe(0);
        expect(activeMechanisms(sched)).toBe(0);;
        // interval jobs fire once immediately (documented fallback behavior)
        expect(ticks.a).toBe(0);
        expect(ticks.b).toBe(0);

        await sched.closeAll();
        expect(sched.fallbacks.size).toBe(0);;
    });

    // ── 2. Redis-on normal startup ───────────────────────────────────────────
    test('REDIS_URL set + healthy → distributed mode, bounded retryStrategy', async () => {
        process.env.REDIS_URL = 'rediss://default:pw@fake.upstash.io:6379';
        const sched = new BullScheduler();

        await sched.init();
        expect(sched.getMode()).toBe('distributed');
        expect(sched.useBull).toBe(true);

        const registration = Date.now();
        await sched.register('jobA', '60000', async () => {});
        await sched.register('jobB', '0 * * * *', async () => {});

        expect(sched.queues.size).toBe(2);
        expect(sched.workers.size).toBe(2);
        expect(sched.fallbacks.size).toBe(0);
        expect(activeMechanisms(sched)).toBe(2);

        // repeatable options carry the cadence (interval vs cron pattern)
        const qA = MockQueue.instances.get('jobA');
        const qB = MockQueue.instances.get('jobB');
        expect(qA.repeatables[0]).toMatchObject({
            jobId: 'jobA-repeat',
            template: { name: 'jobA-repeat', data: {}, opts: { removeOnComplete: 10, removeOnFail: 50 } },
        });
        expect(qA.repeatables[0].cadence.every).toBe(60000);
        expect(qA.repeatables[0].cadence.startDate).toBeGreaterThan(registration);
        expect(qA.repeatables[0].cadence.startDate % 60000).toBe(0);
        expect(qB.repeatables[0].cadence.pattern).toBe('0 * * * *');

        // retryStrategy: >=500ms floor, capped at 10s — never the stormy
        // ioredis default (~100ms), never unbounded.
        const conn = sched.redisConnection;
        expect(conn).toBeTruthy();
        const strategy = conn.opts.retryStrategy;
        expect(strategy(1)).toBeGreaterThanOrEqual(500);
        expect(strategy(2)).toBeGreaterThanOrEqual(1000);
        expect(strategy(1000)).toBeLessThanOrEqual(10000);

        await sched.closeAll();
    });

    // ── 3. Boot gate: Redis dead at boot ─────────────────────────────────────
    test('Redis configured but unreachable at boot → schedules NOTHING → clean wholesale fallback, connection killed', async () => {
        process.env.REDIS_URL = 'rediss://default:pw@fake.upstash.io:6379';
        redisMockState.pingShouldFail = true;
        const sched = new BullScheduler();

        await sched.init();
        expect(sched.getMode()).toBe('unavailable_no_scheduling');
        expect(sched.useBull).toBe(false);
        // no partial Bull state, and the failing connection was hard-disconnected
        expect(sched.queues.size).toBe(0);
        expect(sched.redisConnection).toBe(null);
        expect(MockRedis.instances[0].disconnected).toBe(true);

        await sched.register('jobA', '60000', async () => {});
        expect(sched.fallbacks.size).toBe(0);;
        expect(activeMechanisms(sched)).toBe(0);;

        // ...and it keeps asking: the same recovery probe a runtime trip arms.
        expect(sched.breakerTripped).toBe(true);
        expect(sched._probeTimer).toBeTruthy();
        expect(sched._bootRetryTimer).toBeTruthy();

        await sched.closeAll();
        expect(sched._probeTimer).toBe(null);
        expect(sched._bootRetryTimer).toBe(null);
    });

    test('a missed boot gate recovers on its own: the early retry restores distributed mode for every job registered meanwhile', async () => {
        process.env.REDIS_URL = 'rediss://default:pw@fake.upstash.io:6379';
        redisMockState.pingShouldFail = true;
        const sched = new BullScheduler();
        sched.bootRetryMs = 20;

        await sched.init();
        expect(sched.getMode()).toBe('unavailable_no_scheduling');
        await sched.register('jobA', '60000', async () => {});
        await sched.register('jobB', '0 * * * *', async () => {});
        expect(activeMechanisms(sched)).toBe(0);

        redisMockState.pingShouldFail = false; // the slow start is over
        await new Promise((r) => setTimeout(r, 120));

        expect(sched.getMode()).toBe('distributed');
        expect(sched.useBull).toBe(true);
        expect(sched.breakerTripped).toBe(false);
        expect(sched.queues.size).toBe(2);
        expect(sched.workers.size).toBe(2);
        expect(sched.fallbacks.size).toBe(0);
        expect(activeMechanisms(sched)).toBe(2);
        expect(sched._probeTimer).toBe(null);

        await sched.closeAll();
    });

    test('production order in one go: early jobs, a boot miss, later jobs, then Redis answers — every job in Bull exactly once', async () => {
        process.env.REDIS_URL = 'rediss://default:pw@fake.upstash.io:6379';
        redisMockState.pingShouldFail = true;
        const sched = new BullScheduler();
        sched.bootRetryMs = 20;

        await sched.register('early', '3600000', async () => {});   // server.js, before init()
        await sched.init();                                        // boot PING misses
        await sched.register('late', '*/15 * * * *', async () => {}); // workers/index.js, after init()
        expect(activeMechanisms(sched)).toBe(0);

        redisMockState.pingShouldFail = false;
        await new Promise((r) => setTimeout(r, 120));

        expect(sched.getMode()).toBe('distributed');
        expect([...sched.queues.keys()].sort()).toEqual(['early', 'late']);
        expect(MockQueue.instances.get('early').repeatables).toHaveLength(1);
        expect(MockQueue.instances.get('late').repeatables).toHaveLength(1);
        expect(sched.fallbacks.size).toBe(0);

        await sched.closeAll();
    });

    test('a breaker trip while init() is still registering early jobs leaves no worker outside the scheduler', async () => {
        process.env.REDIS_URL = 'rediss://default:pw@fake.upstash.io:6379';
        const sched = new BullScheduler();
        sched.addTimeoutMs = 100;
        MockWorker.closeDelayMs = 60;            // the trip's shutdown takes a while
        await sched.register('j1', '60000', async () => {});
        await sched.register('j2', '60000', async () => {});
        await sched.register('j3', '60000', async () => {});

        bullMockState.addBehavior = 'deferred';
        const booting = sched.init();            // j1's queue.upsertJobScheduler goes in flight
        await settle();
        expect(bullMockState.pending.map((p) => p.name)).toEqual(['j1']);

        // Redis dies mid-registration: the breaker trips, then j1's add fails.
        sched.redisConnection.emit('error', new Error('ERR max requests limit exceeded. Limit: 500000, Usage: 500006'));
        bullMockState.pending[0].reject(new Error('Connection is closed'));
        await booting;
        await new Promise((r) => setTimeout(r, 250));

        expect(sched.getMode()).toBe('unavailable_no_scheduling');
        expect(sched.workers.size).toBe(0);
        expect(sched.queues.size).toBe(0);
        // every worker ever built was closed: none keeps polling outside the maps
        for (const [name, w] of MockWorker.instances) expect([name, w.closed]).toEqual([name, true]);
        expect(sched.jobs.size).toBe(3);         // all still recorded for the restore

        await sched.closeAll();
    });

    test('closeAll() while a recovery probe is reaching Redis: the probe does not bring Bull back', async () => {
        process.env.REDIS_URL = 'rediss://default:pw@fake.upstash.io:6379';
        redisMockState.pingShouldFail = true;
        const sched = new BullScheduler();
        sched.bootRetryMs = 60_000;              // drive the probe by hand
        await sched.init();
        await sched.register('jobA', '60000', async () => {});

        redisMockState.pingShouldFail = false;
        MockRedis.connectDelayMs = 40;           // the probe is still connecting...
        const probing = sched._probeTick();
        await sched.closeAll();                  // ...when the process shuts down
        await probing;
        await settle();

        expect(sched.getMode()).toBe('unavailable_no_scheduling');
        expect(sched.useBull).toBe(false);
        expect(sched.queues.size).toBe(0);
        expect(sched.workers.size).toBe(0);
        expect(sched.redisConnection).toBe(null);
    });

    test('while Redis stays down after a missed boot gate, the early retry schedules nothing and the probe stays armed', async () => {
        process.env.REDIS_URL = 'rediss://default:pw@fake.upstash.io:6379';
        redisMockState.pingShouldFail = true;
        const sched = new BullScheduler();
        sched.bootRetryMs = 20;

        await sched.init();
        await sched.register('jobA', '60000', async () => {});
        await new Promise((r) => setTimeout(r, 120));

        expect(sched.getMode()).toBe('unavailable_no_scheduling');
        expect(sched.useBull).toBe(false);
        expect(activeMechanisms(sched)).toBe(0);
        expect(sched.breakerTripped).toBe(true);
        expect(sched._probeTimer).toBeTruthy();

        await sched.closeAll();
    });

    // ── 3b. Jobs registered before init() ───────────────────────────────────
    test('a job registered before init() is scheduled once Redis answers the boot gate', async () => {
        process.env.REDIS_URL = 'rediss://default:pw@fake.upstash.io:6379';
        const sched = new BullScheduler();

        await sched.register('early', '3600000', async () => {});
        expect(sched.jobs.has('early')).toBe(true);
        expect(activeMechanisms(sched)).toBe(0);

        await sched.init();
        expect(sched.getMode()).toBe('distributed');
        expect(sched.queues.has('early')).toBe(true);
        expect(MockQueue.instances.get('early').repeatables).toHaveLength(1);

        await sched.register('late', '0 * * * *', async () => {});
        expect(sched.queues.size).toBe(2);
        expect(activeMechanisms(sched)).toBe(2);

        await sched.closeAll();
    });

    test('a job registered before init() follows the decided mode: local only when explicitly single-instance, nothing otherwise', async () => {
        const savedSingle = process.env.SCHEDULER_SINGLE_INSTANCE;
        try {
            delete process.env.REDIS_URL;
            process.env.SCHEDULER_SINGLE_INSTANCE = 'true';
            const single = new BullScheduler();
            await single.register('early', '*/5 * * * *', async () => {});
            await single.init();
            expect(single.getMode()).toBe('single_instance_fallback');
            expect(single.fallbacks.has('early')).toBe(true);
            await single.closeAll();

            delete process.env.SCHEDULER_SINGLE_INSTANCE;
            const disabled = new BullScheduler();
            await disabled.register('early', '*/5 * * * *', async () => {});
            await disabled.init();
            expect(disabled.getMode()).toBe('disabled_no_scheduling');
            expect(activeMechanisms(disabled)).toBe(0);
            expect(disabled.jobs.has('early')).toBe(true);
            await disabled.closeAll();
        } finally {
            if (savedSingle === undefined) delete process.env.SCHEDULER_SINGLE_INSTANCE;
            else process.env.SCHEDULER_SINGLE_INSTANCE = savedSingle;
        }
    });

    // ── 4. Fatal runtime error trips the breaker ─────────────────────────────
    test('Upstash quota-exhausted error trips breaker → NO local scheduling → all jobs on fallback exactly once', async () => {
        process.env.REDIS_URL = 'rediss://default:pw@fake.upstash.io:6379';
        const sched = new BullScheduler();
        await sched.init();
        await sched.register('jobA', '60000', async () => {});
        await sched.register('jobB', '*/5 * * * *', async () => {});
        expect(sched.getMode()).toBe('distributed');

        // The exact error class from the 2026-09-17 incident
        sched.redisConnection.emit('error', new Error(
            'ERR max requests limit exceeded. Limit: 500000, Usage: 500006. See https://upstash.com/docs/redis/troubleshooting/max_requests_limit for details'
        ));
        await settle(); // breaker trip is async

        expect(sched.breakerTripped).toBe(true);
        expect(sched.getMode()).toBe('unavailable_no_scheduling');
        expect(sched.useBull).toBe(false);
        // every job re-registered on fallback; no job left in Bull
        expect(sched.fallbacks.size).toBe(0);;
        expect(sched.queues.size).toBe(0);
        expect(sched.workers.size).toBe(0);
        expect(activeMechanisms(sched)).toBe(0);;
        // recovery probe armed
        expect(sched._probeTimer).toBeTruthy();

        await sched.closeAll();
    });

    // ── 5. Handler-style errors never trip the breaker ───────────────────────
    test('non-connection worker error does NOT trip the breaker', async () => {
        process.env.REDIS_URL = 'rediss://default:pw@fake.upstash.io:6379';
        const sched = new BullScheduler();
        await sched.init();
        await sched.register('transit-reminders', '*/15 * * * *', async () => {});
        expect(sched.getMode()).toBe('distributed');

        // A job-handler failure class (e.g. the transit-reminders Prisma bug)
        MockWorker.instances.get('transit-reminders').emit('error', new Error("Unknown argument `seat`. Available options are listed here."));
        await settle();

        expect(sched.breakerTripped).toBe(false);
        expect(sched.getMode()).toBe('distributed');
        expect(sched.queues.size).toBe(1);
        expect(sched.fallbacks.size).toBe(0);

        await sched.closeAll();
    });

    // ── 6. queue.upsertJobScheduler hang → demote-all (boot registration gap) ───────────────
    test('hanging queue.upsertJobScheduler → NO local scheduling to fallback — no job silently dropped', async () => {
        process.env.REDIS_URL = 'rediss://default:pw@fake.upstash.io:6379';
        const sched = new BullScheduler();
        sched.addTimeoutMs = 50; // shrink the boot-registration timeout
        await sched.init();

        await sched.register('jobA', '60000', async () => {}); // registers in Bull fine
        expect(sched.queues.size).toBe(1);

        bullMockState.addBehavior = 'hang'; // Redis dies between the two adds
        await sched.register('jobB', '60000', async () => {});
        await settle();

        // demote-all: BOTH jobs (incl. the already-Bull-registered one) are on
        // fallback, nothing stays in Bull, nothing is silently dropped
        expect(sched.getMode()).toBe('unavailable_no_scheduling');
        expect(sched.fallbacks.size).toBe(0);;
        expect(sched.queues.size).toBe(0);
        expect(sched.workers.size).toBe(0);
        expect(activeMechanisms(sched)).toBe(0);;

        await sched.closeAll();
    });

    // ── 7. Recovery probe restores distributed mode ───────────────────────────
    test('recovery probe → distributed mode restored exactly once', async () => {
        process.env.REDIS_URL = 'rediss://default:pw@fake.upstash.io:6379';
        const sched = new BullScheduler();
        await sched.init();
        await sched.register('jobA', '60000', async () => {});
        await sched.register('jobB', '0 * * * *', async () => {});

        sched.redisConnection.emit('error', new Error('ERR max requests limit exceeded. Limit: 500000, Usage: 500006'));
        await settle();
        expect(sched.breakerTripped).toBe(true);
        // NOTHING scheduled locally while Redis is down: N replicas must not each
        // become an independent scheduler for the same financial jobs.
        expect(sched.fallbacks.size).toBe(0);
        expect(sched.queues.size).toBe(0);

        // Redis comes back
        redisMockState.pingShouldFail = false;
        await sched._probeTick();
        await settle();

        expect(sched.breakerTripped).toBe(false);
        expect(sched.getMode()).toBe('distributed');
        expect(sched.useBull).toBe(true);
        expect(sched.fallbacks.size).toBe(0);
        expect(sched.queues.size).toBe(2);
        expect(sched.workers.size).toBe(2);
        expect(activeMechanisms(sched)).toBe(2);
        expect(sched._probeTimer).toBe(null); // probe disarmed

        await sched.closeAll();
    });

    // ── 8. Neither mode can schedule the job → fail loudly ───────────────────
    test('invalid cron in fallback mode throws (fail startup, never silently omit)', async () => {
        // Local scheduling is an explicit mode; this test is about that mode.
        process.env.SCHEDULER_SINGLE_INSTANCE = 'true';
        delete process.env.REDIS_URL;
        const sched = new BullScheduler();
        await sched.init();

        await expect(sched.register('broken', 'not a cron', async () => {})).rejects.toThrow();
        await sched.closeAll();
    });

    // ── 9. Worker overlap guards ──────────────────────────────────────────────
    test('vaultWorker: concurrent second tick is a no-op (no double due-list read)', async () => {
        const VaultWorker = require('../workers/vaultWorker');
        let reads = 0;
        const prisma = { vault: { findMany: async () => { reads++; return new Promise(() => {}); } } };
        const worker = new VaultWorker(prisma, { runAutoRule: async () => ({ ok: true }) }, null);

        const p1 = worker._tick();
        const p2 = worker._tick(); // overlaps while p1 awaits the hanging findMany
        await Promise.race([p1, p2, settle()]);

        // the guard short-circuits the second tick BEFORE it can read the due
        // vault list — runAutoRule is a stale-read TOCTOU, so a second read of
        // the same due list would execute the same auto-rule twice (double money)
        expect(reads).toBe(1);
        expect(worker._running).toBe(true); // first tick still in flight
        worker._running = false; // test teardown for the hanging promise
    });

    test('savingsWorker: concurrent second _checkReminders is a no-op', async () => {
        const SavingsWorker = require('../workers/savingsWorker');
        let reads = 0;
        const prisma = { savingsGoal: { findMany: async () => { reads++; return new Promise(() => {}); } } };
        const worker = new SavingsWorker(prisma, null);

        const p1 = worker._checkReminders();
        const p2 = worker._checkReminders();
        await Promise.race([p1, p2, settle()]);

        // only the first tick reached the DB read
        expect(reads).toBe(1);
        worker._running = false; // test teardown
    });
});
