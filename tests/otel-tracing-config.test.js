'use strict';
const { readTracingConfig, startTracing, wrapExporter, makeWarnOnce, DEFAULT_SAMPLE_RATIO } = require('../src/observability/tracing');

describe('tracing configuration', () => {
    test('is off with an empty environment and needs no configuration', () => {
        const c = readTracingConfig({});
        expect(c).toMatchObject({ enabled: false, reason: 'flag-off' });
        expect(startTracing({}, { log: () => { throw new Error('must not log when off'); } })).toMatchObject({ enabled: false, spanProcessors: [] });
    });

    test('needs both the flag and a valid http(s) endpoint', () => {
        expect(readTracingConfig({ OTEL_ENABLED: 'true' })).toMatchObject({ enabled: false, reason: 'no-endpoint' });
        expect(readTracingConfig({ OTEL_ENABLED: 'true', OTEL_EXPORTER_OTLP_ENDPOINT: 'jaeger:4318' })).toMatchObject({ enabled: false, reason: 'bad-endpoint' });
        expect(readTracingConfig({ OTEL_EXPORTER_OTLP_ENDPOINT: 'http://c:4318' })).toMatchObject({ enabled: false, reason: 'flag-off' });
        expect(readTracingConfig({ OTEL_ENABLED: '1', OTEL_EXPORTER_OTLP_ENDPOINT: 'http://c:4318' })).toMatchObject({ enabled: true, endpoint: 'http://c:4318' });
        expect(readTracingConfig({ OTEL_ENABLED: 'true', OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: 'https://t/v1/traces' }).enabled).toBe(true);
    });

    test('sampling ratio defaults low, is clamped, and ignores junk', () => {
        const on = { OTEL_ENABLED: 'true', OTEL_EXPORTER_OTLP_ENDPOINT: 'http://c' };
        expect(DEFAULT_SAMPLE_RATIO).toBeLessThanOrEqual(0.1);
        expect(readTracingConfig(on).sampleRatio).toBe(DEFAULT_SAMPLE_RATIO);
        expect(readTracingConfig({ ...on, OTEL_TRACES_SAMPLE_RATIO: '0.25' }).sampleRatio).toBe(0.25);
        expect(readTracingConfig({ ...on, OTEL_TRACES_SAMPLE_RATIO: '7' }).sampleRatio).toBe(1);
        expect(readTracingConfig({ ...on, OTEL_TRACES_SAMPLE_RATIO: '-1' }).sampleRatio).toBe(0);
        expect(readTracingConfig({ ...on, OTEL_TRACES_SAMPLE_RATIO: 'lots' }).sampleRatio).toBe(DEFAULT_SAMPLE_RATIO);
    });

    test('shares the provider with Sentry only when Sentry has a DSN', () => {
        const on = { OTEL_ENABLED: 'true', OTEL_EXPORTER_OTLP_ENDPOINT: 'http://c' };
        expect(readTracingConfig(on).shareWithSentry).toBe(false);
        expect(readTracingConfig({ ...on, SENTRY_DSN: 'https://x@y/1' }).shareWithSentry).toBe(true);
    });
});

describe('exporter wrapper', () => {
    const SUCCESS = 0;
    const identity = (s) => s;

    test('scrubs spans before the real exporter sees them', (done) => {
        const seen = [];
        const inner = { export: (spans, cb) => { seen.push(...spans); cb({ code: SUCCESS }); }, shutdown: async () => {} };
        wrapExporter(inner, { scrubSpan: (s) => ({ ...s, scrubbed: true }), warnOnce: () => {}, successCode: SUCCESS })
            .export([{ a: 1 }], (r) => { expect(r.code).toBe(SUCCESS); expect(seen).toEqual([{ a: 1, scrubbed: true }]); done(); });
    });

    test('swallows failed exports and thrown errors, reporting success to the SDK', async () => {
        const warn = jest.fn();
        const failing = { export: (_s, cb) => cb({ code: 1, error: new Error('ECONNREFUSED') }), shutdown: async () => { throw new Error('x'); } };
        const throwing = { export: () => { throw new Error('boom'); }, shutdown: async () => {} };
        for (const inner of [failing, throwing]) {
            const w = wrapExporter(inner, { scrubSpan: identity, warnOnce: warn, successCode: SUCCESS });
            const result = await new Promise((resolve) => w.export([{}], resolve));
            expect(result.code).toBe(SUCCESS);
        }
        await expect(wrapExporter(failing, { scrubSpan: identity, warnOnce: warn, successCode: SUCCESS }).shutdown()).resolves.toBeUndefined();
        expect(warn).toHaveBeenCalledTimes(2);
    });

    test('warnOnce logs only the first problem', () => {
        const log = jest.fn();
        const warn = makeWarnOnce(log);
        warn('one'); warn('two'); warn('three');
        expect(log).toHaveBeenCalledTimes(1);
        expect(log.mock.calls[0][0]).toContain('one');
    });
});
