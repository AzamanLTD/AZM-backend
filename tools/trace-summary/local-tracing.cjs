// Preload only in a synthetic local integration fixture. Do not inherit
// collector URLs or authorization headers from the operator's environment.
const path = require('node:path');
if (process.env.LOCAL_TRACE_LAB !== '1' ||
    !/^(shop|stay|floor|mobility|chat|publishing)-loopback\.cjs$/.test(path.basename(process.argv[1] || '')) ||
    path.dirname(path.resolve(process.argv[1])) !== path.resolve(__dirname, '../../test-support')) {
    throw new Error('Local tracing requires a loopback fixture');
}
for (const key of Object.keys(process.env)) {
    if (/^(OTEL_|SENTRY_)/.test(key)) delete process.env[key];
}
process.env.OTEL_ENABLED = 'true';
process.env.OTEL_EXPORTER_OTLP_ENDPOINT = 'http://127.0.0.1:4318';
process.env.OTEL_TRACES_SAMPLE_RATIO = '1';
process.env.OTEL_BSP_SCHEDULE_DELAY = '300';
const tracing = require('../../src/observability/tracing');
if (!tracing.startTracing().enabled) throw new Error('Tracing did not start');
