'use strict';

const http = require('node:http');
const { monitorEventLoopDelay, performance } = require('node:perf_hooks');

const areas = 'eat shop stay ride fuel chat groups stories marketplace storefront orders work till locations catalogue payments assistant other'.split(' ');
const events = 'frames slowFrames assistantOpened assistantSuggested assistantAccepted assistantFailed'.split(' ');
const limits = [5, 10, 25, 50, 100, 250, 500, 750, 1000, 1500, 2500, 5000, 10000, Infinity];
const classes = ['1xx', '2xx', '3xx', '4xx', '5xx', 'aborted'];
const zero = keys => Object.fromEntries(keys.map(key => [key, 0]));
const group = new Map(Object.entries({
    'dine-in': 'eat', restaurant: 'eat', retail: 'shop', hotel: 'stay', reservations: 'stay',
    transit: 'ride', fuel: 'fuel', chat: 'chat', 'direct-messages': 'chat', 'chat-upload': 'chat',
    'group-chats': 'groups', groups: 'groups', stories: 'stories', marketplace: 'marketplace',
    storefront: 'storefront', orders: 'orders', employees: 'work', pos: 'till', locations: 'locations',
    products: 'catalogue', 'external-payments': 'payments', 'payment-requests': 'payments', payments: 'payments', wallet: 'payments', transfers: 'payments', assistant: 'assistant',
}));

function classify(path) {
    const [, api, root, section, detail] = path.replace(/^\/api\/v\d+(?=\/|$)/, '/api').split('/', 5);
    if (api !== 'api' || root === 'telemetry' || (root === 'admin' && section === 'system-health')) return null;
    if (root === 'business') {
        if (detail === 'menu') return 'eat';
        return group.get(detail) || group.get(section) || 'marketplace';
    }
    if (root === 'friends' && section === 'chat') return 'chat';
    if (root === 'business-os' || root === 'marketplace') return group.get(section) || group.get(root) || 'other';
    return group.get(root) || 'other';
}

function row() {
    return { statuses: zero(classes), bins: limits.map(() => 0), requests: 0, sum: 0, slow: 0 };
}

function record(r, status, ms) {
    r.requests++;
    r.statuses[status]++;
    r.sum += ms;
    if (ms >= 1000) r.slow++;
    r.bins[limits.findIndex(limit => ms <= limit)]++;
}

// The rolling estimate reports the bucket ceiling. Beyond the last finite
// bucket return unknown, but retain the slow request in threshold checks.
function percentile(r) {
    let rank = Math.ceil(r.requests * .95);
    for (let i = 0; i < limits.length; i++) {
        rank -= r.bins[i];
        if (rank <= 0) return limits[i];
    }
    return null;
}

function createOperations(now = Date.now) {
    const totals = new Map(areas.map(area => [area, row()]));
    const client = zero(events);
    const recent = new Array(30);
    const history = new Array(60);
    const started = now();
    let timer, server, delay, cpuPercent = null, eventLoopP95Millis = null;

    function bucket(ring, tick, init) {
        const index = tick % ring.length;
        if (ring[index]?.tick !== tick) ring[index] = { tick, ...init() };
        return ring[index];
    }

    function add(area, status, ms) {
        const time = now();
        const slot = bucket(recent, Math.floor(time / 10000), () => ({ rows: {}, client: zero(events) }));
        const minute = bucket(history, Math.floor(time / 60000), () => ({ requests: 0, serverErrors: 0 }));
        minute.requests++;
        if (status === '5xx') minute.serverErrors++;
        record(totals.get(area), status, ms);
        record(slot.rows[area] ??= row(), status, ms);
    }

    function observe(req, res, next) {
        const area = classify(req.path);
        if (area && req.method !== 'OPTIONS') {
            const start = performance.now();
            res.once('close', () => add(area, res.writableFinished
                ? Math.floor(res.statusCode / 100) + 'xx' : 'aborted', performance.now() - start));
        }
        next();
    }

    function ingest(req, res) {
        const counts = req.body?.counts;
        if (!counts || typeof counts !== 'object' || Array.isArray(counts) ||
            Object.keys(req.body).length !== 1 || Object.keys(counts).length !== events.length ||
            events.some(k => !Object.hasOwn(counts, k) || !Number.isSafeInteger(counts[k]) ||
                counts[k] < 0 || counts[k] > 100000) || counts.slowFrames > counts.frames) return res.sendStatus(400);
        const slot = bucket(recent, Math.floor(now() / 10000), () => ({ rows: {}, client: zero(events) }));
        for (const key of events) {
            client[key] += counts[key];
            slot.client[key] += counts[key];
        }
        slot.reports = (slot.reports || 0) + 1;
        return res.status(204).end();
    }

    function runtime() {
        const { rss, heapUsed } = process.memoryUsage();
        return { rssBytes: rss, heapUsedBytes: heapUsed, uptimeSeconds: Math.floor(process.uptime()),
            cpuPercent, eventLoopP95Millis };
    }

    function snapshot() {
        const time = now();
        const tick = Math.floor(time / 10000);
        const combined = {}, alerts = [], counts = zero(events);
        let reports = 0;
        for (const slot of recent) {
            if (!slot || slot.tick <= tick - recent.length || slot.tick > tick) continue;
            reports += slot.reports || 0;
            for (const key of events) counts[key] += slot.client[key];
            for (const [area, r] of Object.entries(slot.rows)) {
                const dest = combined[area] ??= row();
                dest.requests += r.requests;
                dest.slow += r.slow;
                for (const key of classes) dest.statuses[key] += r.statuses[key];
                r.bins.forEach((n, i) => { dest.bins[i] += n; });
            }
        }
        const present = r => {
            const p95 = r.requests ? percentile(r) : null;
            return { requests: r.requests, clientErrors: r.statuses['4xx'], serverErrors: r.statuses['5xx'],
                aborted: r.statuses.aborted, p95Millis: Number.isFinite(p95) ? p95 : null };
        };
        const everything = row();
        for (const [area, r] of Object.entries(combined)) {
            everything.requests += r.requests;
            for (const key of classes) everything.statuses[key] += r.statuses[key];
            r.bins.forEach((n, i) => { everything.bins[i] += n; });
            const serverErrors = r.statuses['5xx'];
            combined[area] = present(r);
            if (r.requests >= 20) {
                if (serverErrors / r.requests >= .05) alerts.push({ area, reason: 'errors' });
                if (r.slow > r.requests * .05) alerts.push({ area, reason: 'latency' });
            }
        }
        const minutes = [];
        const end = Math.floor(time / 60000);
        for (let t = Math.max(end - history.length + 1, Math.floor(started / 60000)); t <= end; t++) {
            const item = history[t % history.length];
            minutes.push({ at: new Date(t * 60000).toISOString(), requests: item?.tick === t ? item.requests : 0,
                serverErrors: item?.tick === t ? item.serverErrors : 0 });
        }
        return { generatedAt: new Date(time).toISOString(), windowSeconds: 300, overall: present(everything), areas: combined,
            alerts, runtime: runtime(), history: minutes, client: reports ? { reports, ...counts } : null };
    }

    function metrics() {
        const lines = ['# TYPE azm_http_requests_total counter'];
        for (const [area, r] of totals) {
            for (const key of classes) lines.push('azm_http_requests_total{area="' + area + '",status_class="' + key + '"} ' + r.statuses[key]);
        }
        lines.push('# TYPE azm_http_request_duration_seconds histogram');
        for (const [area, r] of totals) {
            const prefix = 'azm_http_request_duration_seconds';
            let sum = 0;
            limits.forEach((ms, i) => {
                sum += r.bins[i];
                const le = Number.isFinite(ms) ? ms / 1000 : '+Inf';
                lines.push(prefix + '_bucket{area="' + area + '",le="' + le + '"} ' + sum);
            });
            lines.push(prefix + '_count{area="' + area + '"} ' + r.requests, prefix + '_sum{area="' + area + '"} ' + r.sum / 1000);
        }
        lines.push('# TYPE azm_client_events_total counter');
        for (const key of events) lines.push('azm_client_events_total{event="' + key + '"} ' + client[key]);
        const r = runtime();
        for (const [key, value] of Object.entries({
            process_resident_memory_bytes: r.rssBytes, process_heap_used_bytes: r.heapUsedBytes,
            process_uptime_seconds: r.uptimeSeconds, process_cpu_percent: r.cpuPercent,
            event_loop_p95_seconds: r.eventLoopP95Millis === null ? null : r.eventLoopP95Millis / 1000,
        })) {
            if (value !== null) lines.push('# TYPE azm_' + key + ' gauge', 'azm_' + key + ' ' + value);
        }
        return lines.join('\n') + '\n';
    }

    function start(port = 53122) {
        if (timer) return server;
        delay = monitorEventLoopDelay({ resolution: 10 });
        delay.enable();
        let last = process.cpuUsage(), at = performance.now();
        timer = setInterval(() => {
            const current = process.cpuUsage(), time = performance.now();
            cpuPercent = (current.user + current.system - last.user - last.system) / ((time - at) * 10);
            last = current;
            at = time;
            eventLoopP95Millis = delay.count ? delay.percentile(95) / 1e6 : null;
            delay.reset();
        }, 10000);
        timer.unref();
        server = http.createServer((req, res) => {
            if (req.method !== 'GET' || req.url !== '/metrics' || req.headers.origin ||
                req.headers.host !== '127.0.0.1:' + server.address()?.port) return res.writeHead(404).end();
            res.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4', 'Cache-Control': 'no-store' });
            res.end(metrics());
        });
        server.on('error', () => console.warn('Local operations exporter unavailable'));
        return server.listen(port, '127.0.0.1').unref();
    }

    function stop() {
        clearInterval(timer);
        timer = null;
        delay?.disable();
        server?.close();
    }

    return { observe, ingest, add, snapshot, metrics, start, stop };
}

const enabled = process.env.OPERATIONS_ENABLED === '1';
const instance = createOperations();
function mountClient(app, generalLimiter, protectActive) {
    if (!enabled) return;
    const { rateLimit } = require('express-rate-limit');
    app.post('/api/telemetry/client', generalLimiter, protectActive,
        rateLimit({ windowMs: 60000, limit: 6, keyGenerator: req => String(req.user.id) }), instance.ingest);
}

function getOperations(req, res) {
    res.set('Cache-Control', 'private, no-store');
    if (!enabled) return res.sendStatus(404);
    return res.json({ success: true, data: instance.snapshot() });
}
module.exports = { ...instance, enabled, mountClient, getOperations, createOperations, classify };
