// Every scheduled job leaves a record of its last run for the admin System page.
jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { createJobRuns, cadenceMs } = require('../src/observability/jobRuns');
const { BullScheduler } = require('../src/lib/bullScheduler');

const MINUTE = 60_000;
const clock = (start = Date.parse('2026-12-24T10:00:00Z')) => {
    const now = () => now.time;
    now.time = start;
    return now;
};
const only = (runs, scheduling = true) => runs.list({ scheduling })[0];

describe('how often a job is meant to run', () => {
    test.each([
        ['30000', 30_000], ['*/15 * * * *', 15 * MINUTE], ['* * * * *', MINUTE], ['17 * * * *', 60 * MINUTE],
        ['0 3 * * *', 24 * 60 * MINUTE], ['0 0 * * 0', 7 * 24 * 60 * MINUTE],
    ])('%s', (expr, expected) => expect(cadenceMs(expr)).toBe(expected));

    test.each(['0', '', 'soon', '0 0 1 * *', '0 9-17 * * *', '*/5 9 * * *'])('%s is unknown, so the job is never called late', (expr) => {
        expect(cadenceMs(expr)).toBeNull();
        const now = clock();
        const runs = createJobRuns(now);
        runs.track('odd', expr, () => {});
        now.time += 90 * 24 * 60 * MINUTE;
        expect(only(runs).state).toBe('waiting');
    });
});

describe('the state of a job', () => {
    test('waiting, then ok, then late after two missed turns', async () => {
        const now = clock();
        const runs = createJobRuns(now);
        const run = runs.track('payouts', '60000', async () => { now.time += 250; return 'done'; });
        expect(only(runs)).toMatchObject({ name: 'payouts', state: 'waiting', everyMillis: 60_000, lastStartedAt: null, lastDurationMillis: null, runs: 0 });
        await expect(run()).resolves.toBe('done');
        expect(only(runs)).toMatchObject({ state: 'ok', lastDurationMillis: 250, runs: 1, failures: 0, lastError: null });
        now.time += 3 * MINUTE;
        expect(only(runs).state).toBe('ok');
        now.time += 1000;
        expect(only(runs).state).toBe('late');
    });

    test('a job that never ran is late too, once its time has passed', () => {
        const now = clock();
        const runs = createJobRuns(now);
        runs.track('never', '60000', () => {});
        now.time += 4 * MINUTE;
        expect(only(runs).state).toBe('late');
    });

    test('a failure is kept, passed on unchanged, and cleared by the next good run', async () => {
        const now = clock();
        const runs = createJobRuns(now);
        const failure = new Error("\nInvalid `prisma.trade.findMany()` invocation in\n/app/x.js:1\n\nCan't reach database server at `ep-cool-1.eu.neon.tech`:`5432`");
        const handler = jest.fn().mockRejectedValueOnce(failure).mockResolvedValue(undefined);
        const run = runs.track('sweep', '60000', handler);
        await expect(run({ id: 7 })).rejects.toBe(failure);
        expect(handler).toHaveBeenCalledWith({ id: 7 });
        const seen = only(runs);
        expect(seen).toMatchObject({ state: 'failed', failures: 1 });
        expect(seen.lastError).toMatch(/^Can't reach database server/);
        expect(seen.lastError).not.toMatch(/neon|5432/);
        now.time += 1000;
        await run();
        expect(only(runs).state).toBe('ok');
    });

    test('running, and late when a run does not end', async () => {
        const now = clock();
        const runs = createJobRuns(now);
        let finish;
        const pending = runs.track('slow', '60000', () => new Promise((resolve) => { finish = resolve; }))();
        expect(only(runs).state).toBe('running');
        now.time += 16 * MINUTE;
        expect(only(runs).state).toBe('late');
        finish();
        await pending;
        expect(only(runs).state).toBe('ok');
    });

    test('off when nothing is being scheduled, never late or ok', () => {
        const runs = createJobRuns(clock());
        runs.track('any', '60000', () => {});
        expect(only(runs, false).state).toBe('off');
    });
});

describe('the scheduler', () => {
    afterEach(() => { delete process.env.SCHEDULER_SINGLE_INSTANCE; });

    test('records the runs of the jobs it starts', async () => {
        process.env.SCHEDULER_SINGLE_INSTANCE = 'true';
        const scheduler = new BullScheduler();
        await scheduler.init();
        const handler = jest.fn().mockResolvedValue(undefined);
        await scheduler.register('tick', '3600000', handler);
        await new Promise((resolve) => setImmediate(resolve));
        expect(handler).toHaveBeenCalledTimes(1);
        expect(scheduler.getJobStatus()).toMatchObject({ mode: 'single_instance_fallback', scheduling: true, jobs: [{ name: 'tick', state: 'ok', runs: 1 }] });
        await scheduler.closeAll();
    });

    test('says plainly that jobs are off when it schedules nothing', async () => {
        const url = process.env.REDIS_URL;
        delete process.env.REDIS_URL;
        const scheduler = new BullScheduler();
        await scheduler.init();
        await scheduler.register('tick', '60000', jest.fn());
        expect(scheduler.getJobStatus()).toMatchObject({ mode: 'disabled_no_scheduling', scheduling: false, jobs: [{ state: 'off', runs: 0 }] });
        if (url !== undefined) process.env.REDIS_URL = url;
        await scheduler.closeAll();
    });
});
