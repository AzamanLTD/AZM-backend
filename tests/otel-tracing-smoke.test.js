'use strict';
// End-to-end checks for OpenTelemetry tracing. A child process boots the real
// bootstrap and serves a request; a local fake collector on 127.0.0.1 stands in
// for Jaeger. No real collector is ever contacted.
const http = require('http');
const path = require('path');
const { spawn } = require('child_process');

const FIXTURE = path.join(__dirname, '..', '__tests__', 'helpers', 'otel-smoke-app.js');

function runFixture(env) {
    return new Promise((resolve, reject) => {
        const cleanEnv = { ...process.env };
        for (const k of Object.keys(cleanEnv)) if (/^OTEL_|^SENTRY_/.test(k)) delete cleanEnv[k];
        const child = spawn(process.execPath, [FIXTURE], { env: { ...cleanEnv, ...env } });
        let out = ''; let err = '';
        child.stdout.on('data', (d) => { out += d; });
        child.stderr.on('data', (d) => { err += d; });
        const timer = setTimeout(() => { child.kill(); reject(new Error('fixture timed out: ' + err)); }, 90000);
        child.on('close', (code) => {
            clearTimeout(timer);
            let report = null;
            try { report = JSON.parse(out.trim().split('\n').pop()); } catch (_e) { /* leave null */ }
            resolve({ code, report, err });
        });
    });
}

function startCollector() {
    const bodies = [];
    const server = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
            bodies.push({ url: req.url, text: Buffer.concat(chunks).toString('utf8') });
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end('{}');
        });
    });
    return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, bodies, port: server.address().port })));
}

function spansOf(bodies) {
    const spans = [];
    for (const b of bodies) {
        let json; try { json = JSON.parse(b.text); } catch (_e) { continue; }
        for (const rs of json.resourceSpans || []) for (const ss of rs.scopeSpans || []) for (const s of ss.spans || []) spans.push(s);
    }
    return spans;
}

describe('OpenTelemetry tracing end to end', () => {
    jest.setTimeout(120000);

    test('flag off: the server runs and no OpenTelemetry exporter or instrumentation loads', async () => {
        const { code, report } = await runFixture({});
        expect(code).toBe(0);
        expect(report).toMatchObject({ status: 200, enabled: false, reason: 'flag-off', loadedOtelPackages: 0 });
    });

    test('flag on without an endpoint: tracing stays off, one log line, boot succeeds', async () => {
        const { code, report, err } = await runFixture({ OTEL_ENABLED: 'true' });
        expect(code).toBe(0);
        expect(report).toMatchObject({ status: 200, enabled: false, reason: 'no-endpoint', loadedOtelPackages: 0 });
        expect(err.match(/\[otel\] tracing not started/g)).toHaveLength(1);
    });

    test('flag on with a collector: sends scrubbed Express spans, no secrets anywhere in the payload', async () => {
        const collector = await startCollector();
        try {
            const { code, report } = await runFixture({
                OTEL_ENABLED: 'true',
                OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${collector.port}`,
                OTEL_TRACES_SAMPLE_RATIO: '1',
            });
            expect(code).toBe(0);
            expect(report).toMatchObject({ status: 200, enabled: true, mode: 'standalone' });
            expect(collector.bodies.length).toBeGreaterThan(0);
            expect(collector.bodies.every((b) => b.url === '/v1/traces')).toBe(true);

            const spans = spansOf(collector.bodies);
            const attrOf = (s, k) => (s.attributes || []).find((a) => a.key === k);
            const routed = spans.find((s) => attrOf(s, 'http.route') && /orders/.test(JSON.stringify(attrOf(s, 'http.route'))));
            expect(routed).toBeTruthy();
            expect(JSON.stringify(attrOf(routed, 'http.route'))).toContain('/api/orders/:id/pay');
            // The health probe is not traced on the server side (kind 2 = SERVER; the
            // fixture's own outgoing client span for the probe is not the server's).
            expect(spans.some((s) => s.kind === 2 && JSON.stringify(s.attributes).includes('/health'))).toBe(false);
            expect(spans.some((s) => s.kind === 2 && /orders/.test(JSON.stringify(s.attributes)))).toBe(true);

            const raw = collector.bodies.map((b) => b.text).join('\n');
            for (const secret of ['SECRETQUERY', '0244123456', 'secrettokenvalue', 'topsecret', 'Bearer abc']) {
                expect(raw).not.toContain(secret);
            }
        } finally {
            collector.server.close();
        }
    });

    test('collector down: requests succeed, process exits cleanly, one warning only', async () => {
        const { code, report, err } = await runFixture({
            OTEL_ENABLED: 'true',
            OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:1',
            OTEL_TRACES_SAMPLE_RATIO: '1',
        });
        expect(code).toBe(0);
        expect(report).toMatchObject({ status: 200, enabled: true });
        const warnings = err.match(/\[otel\] trace export problem/g) || [];
        expect(warnings.length).toBeLessThanOrEqual(1);
    });
});
