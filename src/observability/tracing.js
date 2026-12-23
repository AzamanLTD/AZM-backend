'use strict';
const isClientReport = require('./clientReport');
// =============================================================================
// OpenTelemetry tracing (off by default).
//
// Turn it on with OTEL_ENABLED=true plus an OTLP/HTTP endpoint. With the flag
// off, nothing in this file loads an OpenTelemetry package: the cost is one
// environment lookup at boot.
//
// Environment:
//   OTEL_ENABLED                      "true" or "1" to switch tracing on.
//   OTEL_EXPORTER_OTLP_ENDPOINT       Collector base URL, e.g. http://jaeger:4318
//     (or OTEL_EXPORTER_OTLP_TRACES_ENDPOINT for the full traces URL).
//   OTEL_EXPORTER_OTLP_HEADERS        Optional auth headers, standard format.
//   OTEL_TRACES_SAMPLE_RATIO          0 to 1, default 0.05.
//   OTEL_SERVICE_NAME                 Default "azaman-backend".
//
// Safety rules this file keeps:
//   * A missing endpoint switches tracing off with one log line. It never
//     falls back to localhost.
//   * The exporter swallows every failure and logs the first one only, so a
//     collector that is down cannot slow, break or crash the server.
//   * Every span passes through the scrubber before export.
// =============================================================================

const DEFAULT_SAMPLE_RATIO = 0.05;
const DEFAULT_SERVICE_NAME = 'azaman-backend';

function isTruthy(v) {
    return typeof v === 'string' && ['1', 'true', 'yes', 'on'].includes(v.trim().toLowerCase());
}

/** Reads and validates the settings. Pure: takes the environment as an argument. */
function readTracingConfig(env = process.env) {
    const enabledFlag = isTruthy(env.OTEL_ENABLED);
    const endpoint = (env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT || env.OTEL_EXPORTER_OTLP_ENDPOINT || '').trim();
    let sampleRatio = DEFAULT_SAMPLE_RATIO;
    const raw = env.OTEL_TRACES_SAMPLE_RATIO;
    if (raw !== undefined && String(raw).trim() !== '') {
        const n = Number(raw);
        if (Number.isFinite(n)) sampleRatio = Math.min(1, Math.max(0, n));
    }
    let reason = null;
    if (!enabledFlag) reason = 'flag-off';
    else if (!endpoint) reason = 'no-endpoint';
    else if (!/^https?:\/\//i.test(endpoint)) reason = 'bad-endpoint';
    return {
        enabled: reason === null,
        reason,
        endpoint,
        sampleRatio,
        serviceName: (env.OTEL_SERVICE_NAME || DEFAULT_SERVICE_NAME).trim() || DEFAULT_SERVICE_NAME,
        // Sentry already owns the OpenTelemetry provider when it has a DSN.
        shareWithSentry: Boolean(env.SENTRY_DSN),
    };
}

/**
 * Wraps an exporter so it scrubs every span and can never fail the caller.
 * Failures are reported once through `warnOnce`.
 */
function wrapExporter(inner, { scrubSpan, warnOnce, successCode }) {
    return {
        export(spans, resultCallback) {
            let done = false;
            const finish = (result) => {
                if (done) return;
                done = true;
                if (result && result.code !== successCode) {
                    warnOnce(result.error ? result.error.message || String(result.error) : 'export failed');
                }
                try { resultCallback({ code: successCode }); } catch (_e) { /* never throw into the SDK */ }
            };
            try {
                inner.export(spans.map(scrubSpan), finish);
            } catch (err) {
                warnOnce(err && err.message ? err.message : String(err));
                finish(null);
            }
        },
        shutdown() {
            try { return Promise.resolve(inner.shutdown()).catch(() => undefined); } catch (_e) { return Promise.resolve(); }
        },
        forceFlush() {
            try {
                return typeof inner.forceFlush === 'function'
                    ? Promise.resolve(inner.forceFlush()).catch(() => undefined)
                    : Promise.resolve();
            } catch (_e) { return Promise.resolve(); }
        },
    };
}

function makeWarnOnce(log) {
    let warned = false;
    return (message) => {
        if (warned) return;
        warned = true;
        try { log(`[otel] trace export problem (further problems will not be logged): ${message}`); } catch (_e) { /* ignore */ }
    };
}

let state = { started: false, provider: null, flush: null };

/**
 * Starts tracing when the environment asks for it. Never throws.
 * Returns { enabled, reason, spanProcessors } where spanProcessors is only
 * filled in Sentry-sharing mode, for Sentry.init({ openTelemetrySpanProcessors }).
 */
function startTracing(env = process.env, { log = console.warn } = {}) {
    const config = readTracingConfig(env);
    if (!config.enabled) {
        if (config.reason !== 'flag-off') {
            try { log(`[otel] tracing not started (${config.reason}): set OTEL_EXPORTER_OTLP_ENDPOINT to an http(s) URL`); } catch (_e) { /* ignore */ }
        }
        return { enabled: false, reason: config.reason, spanProcessors: [] };
    }
    if (state.started) return { enabled: true, reason: null, spanProcessors: [] };

    try {
        const { diag, DiagLogLevel } = require('@opentelemetry/api');
        const { BatchSpanProcessor, ParentBasedSampler, TraceIdRatioBasedSampler } = require('@opentelemetry/sdk-trace-base');
        const { ExportResultCode } = require('@opentelemetry/core');
        const { OTLPTraceExporter } = require('@opentelemetry/exporter-trace-otlp-http');
        const { scrubSpan } = require('./spanScrubber');

        const warnOnce = makeWarnOnce(log);
        // OpenTelemetry's own diagnostics go through the same one-time warning.
        diag.setLogger({
            error: (m) => warnOnce(String(m)),
            warn: () => {}, info: () => {}, debug: () => {}, verbose: () => {},
        }, { logLevel: DiagLogLevel.ERROR, suppressOverrideMessage: true });

        const exporterOptions = { timeoutMillis: 5000 };
        // Standard variables are read by the exporter itself; only the traces URL
        // needs the path appended when a base endpoint was given.
        if (!env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT) {
            exporterOptions.url = `${config.endpoint.replace(/\/+$/, '')}/v1/traces`;
        }
        const exporter = wrapExporter(new OTLPTraceExporter(exporterOptions), {
            scrubSpan, warnOnce, successCode: ExportResultCode.SUCCESS,
        });
        const processor = new BatchSpanProcessor(exporter, {
            maxQueueSize: 1024,
            maxExportBatchSize: 256,
            scheduledDelayMillis: 5000,
            exportTimeoutMillis: 5000,
        });
        state.started = true;
        state.flush = async () => {
            await Promise.race([
                processor.forceFlush().then(() => processor.shutdown()),
                new Promise((resolve) => setTimeout(resolve, 3000).unref()),
            ]);
        };

        if (config.shareWithSentry) {
            // Sentry's own instrumentation produces the spans; we only add an exporter.
            return { enabled: true, reason: null, mode: 'sentry', spanProcessors: [processor] };
        }

        const { NodeTracerProvider } = require('@opentelemetry/sdk-trace-node');
        const { resourceFromAttributes } = require('@opentelemetry/resources');
        const { registerInstrumentations } = require('@opentelemetry/instrumentation');
        const { HttpInstrumentation } = require('@opentelemetry/instrumentation-http');
        const { ExpressInstrumentation } = require('@opentelemetry/instrumentation-express');
        const { PgInstrumentation } = require('@opentelemetry/instrumentation-pg');
        const { PrismaInstrumentation } = require('@prisma/instrumentation');

        const provider = new NodeTracerProvider({
            resource: resourceFromAttributes({ 'service.name': config.serviceName }),
            sampler: new ParentBasedSampler({ root: new TraceIdRatioBasedSampler(config.sampleRatio) }),
            spanProcessors: [processor],
        });
        provider.register();
        state.provider = provider;
        registerInstrumentations({
            tracerProvider: provider,
            instrumentations: [
                new HttpInstrumentation({
                    // Health probes would otherwise be most of the traffic.
                    ignoreIncomingRequestHook: (req) => isClientReport(req) || /^\/(health|healthz|ready|live)(\/|\?|$)/.test(req.url || ''),
                }),
                new ExpressInstrumentation(),
                new PgInstrumentation({ enhancedDatabaseReporting: false, requireParentSpan: true }),
                new PrismaInstrumentation(),
            ],
        });
        return { enabled: true, reason: null, mode: 'standalone', spanProcessors: [] };
    } catch (err) {
        try { log(`[otel] tracing could not start and is off: ${err && err.message ? err.message : err}`); } catch (_e) { /* ignore */ }
        return { enabled: false, reason: 'start-failed', spanProcessors: [] };
    }
}

/** Flushes and stops tracing. Never throws, waits at most about three seconds. */
async function shutdownTracing() {
    try {
        if (state.flush) await state.flush();
        if (state.provider) await Promise.race([state.provider.shutdown(), new Promise((r) => setTimeout(r, 1000).unref())]);
    } catch (_e) { /* tracing must never block shutdown */ } finally {
        state = { started: false, provider: null, flush: null };
    }
}

module.exports = { readTracingConfig, startTracing, shutdownTracing, wrapExporter, makeWarnOnce, DEFAULT_SAMPLE_RATIO };
