'use strict';
// Child-process fixture for the tracing tests. It boots the real tracing
// bootstrap first (exactly as instrument.js does), then loads express and pg,
// serves one request to itself and reports what happened on stdout as JSON.
// Run only by tests/otel-tracing-smoke.test.js, against a local fake collector.
const path = require('path');

const tracing = require(path.join(__dirname, '..', '..', 'src', 'observability', 'tracing'));
const started = tracing.startTracing(process.env, { log: (m) => process.stderr.write(m + '\n') });

const express = require('express');
const http = require('http');
require('pg');

const app = express();
app.get('/health', (_req, res) => res.json({ ok: true }));
app.post('/api/orders/:id/pay', (req, res) => res.json({ paid: true, id: req.params.id }));

const server = app.listen(0, '127.0.0.1', () => {
    const port = server.address().port;
    const send = (pathName, method, cb) => {
        const req = http.request({
            host: '127.0.0.1', port, path: pathName, method,
            headers: { authorization: 'Bearer abc.def.secrettokenvalue', cookie: 'sid=topsecret', 'x-phone': '0244123456' },
        }, (res) => { res.resume(); res.on('end', () => cb(res.statusCode)); });
        req.end();
    };
    send('/api/orders/12/pay?token=SECRETQUERY&phone=0244123456', 'POST', (status) => {
        send('/health', 'GET', async () => {
            const loaded = Object.keys(require.cache).filter((k) =>
                /exporter-trace-otlp-http|instrumentation-http|instrumentation-express|instrumentation-pg|sdk-trace-node|@prisma[\\/]instrumentation/.test(k));
            await tracing.shutdownTracing();
            server.close();
            process.stdout.write(JSON.stringify({ status, enabled: started.enabled, reason: started.reason, mode: started.mode, loadedOtelPackages: loaded.length }) + '\n');
            process.exit(0);
        });
    });
});
