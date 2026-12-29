'use strict';
// =============================================================================
// GET /api/admin/system-health/overview — how the whole system is doing.
//
// Read-only. Each part is worked out on its own: a part that cannot be read is
// null with a plain reason beside it, never a zero and never a failed page.
// Counts are shared for a minute and stopped by the database after 1.5 seconds,
// so leaving the page open costs a handful of small queries a minute.
// =============================================================================
const logger = require('../config/logger');
const operations = require('./operations');
const { cached, limited } = require('./cachedRead');
const { OF_REAL_BUSINESS } = require('../../services/testingBusiness');
const { listProviders } = require('./providers');

const DAY = 86_400_000;
const commit = () => {
    const sha = String(process.env.RENDER_GIT_COMMIT || '');
    return /^[0-9a-f]{7,40}$/i.test(sha) ? sha : null;
};

/** One part of the page: its value, or null and the reason. */
async function part(name, reason, work) {
    try {
        return { value: await work(), reason: null };
    } catch (err) {
        logger.warn({ err, part: name }, '[system-view] part could not be read');
        return { value: null, reason };
    }
}

function memory() {
    const { rss, heapUsed, heapTotal } = process.memoryUsage();
    const limit = typeof process.constrainedMemory === 'function' ? process.constrainedMemory() : 0;
    // Without a container limit Node answers 0 or an absurdly large number.
    return { rssBytes: rss, heapUsedBytes: heapUsed, heapTotalBytes: heapTotal, limitBytes: limit > 0 && limit < 2 ** 40 ? limit : null };
}

function requests() {
    if (!operations.enabled) {
        return { value: null, reason: 'Request timing is switched off on this server. Turn on OPERATIONS_ENABLED to see it.' };
    }
    const { windowSeconds, overall, alerts, runtime } = operations.snapshot();
    return {
        value: {
            windowSeconds, ...overall,
            errorRate: overall.requests ? overall.serverErrors / overall.requests : null,
            slowOrFailingAreas: [...new Set(alerts.map((alert) => alert.area))],
            cpuPercent: runtime.cpuPercent,
        },
        reason: null,
    };
}

function server() {
    const uptime = process.uptime();
    return {
        commit: commit(),
        branch: process.env.RENDER_GIT_BRANCH || null,
        version: require('../../package.json').version || null,
        startedAt: new Date(Date.now() - uptime * 1000).toISOString(),
        uptimeSeconds: Math.floor(uptime),
        node: process.version,
        environment: process.env.NODE_ENV || null,
        memory: memory(),
    };
}

/** People connected to this server now: each person once, however many screens are open. */
function connected(io, bridge) {
    if (!io || !io.of) throw new Error('sockets are not running');
    const people = new Set(), staff = new Set();
    for (const socket of io.of('/').sockets.values()) {
        const user = socket.user;
        if (user && user.id !== undefined) (user.role === 'ADMIN' ? staff : people).add(String(user.id));
    }
    if (bridge && bridge.wsClients) for (const id of bridge.wsClients.keys()) if (!staff.has(String(id))) people.add(String(id));
    return { people: people.size, admins: staff.size };
}

const COUNTS = [
    { key: 'orders', label: 'Orders', model: 'businessOrder', where: OF_REAL_BUSINESS, about: 'Every order started, including those still waiting for payment. Dine-in tables and testing businesses are not in this count.' },
    { key: 'bookings', label: 'Bookings', model: 'reservation', where: OF_REAL_BUSINESS, about: 'Stays and table or service bookings made. Testing businesses are not in this count.' },
    { key: 'rides', label: 'Rides', model: 'transitBooking', where: OF_REAL_BUSINESS, about: 'Rides and trips booked. Testing businesses are not in this count.' },
    { key: 'chats', label: 'Chat messages', model: 'directMessage', about: 'Messages between two people. Group messages are not in this count. What was said is never read.' },
    { key: 'signUps', label: 'Sign-ups', model: 'user', about: 'New accounts.' },
];

/** Today so far, against yesterday up to the same time. Ghana keeps UTC, so the day starts at 00:00 UTC. */
async function activity(prisma) {
    const now = Date.now();
    const start = now - (now % DAY);
    const items = [];
    // One after another, so an open admin page never takes more than one connection.
    for (const { key, label, model, where, about } of COUNTS) {
        const read = await part(`activity.${key}`, 'The count took too long or could not be read.', async () => {
            const [today, yesterday] = await limited(prisma, [
                prisma[model].count({ where: { ...where, createdAt: { gte: new Date(start) } } }),
                prisma[model].count({ where: { ...where, createdAt: { gte: new Date(start - DAY), lt: new Date(now - DAY) } } }),
            ]);
            return { today, yesterday };
        });
        items.push({ key, label, about, today: read.value ? read.value.today : null, yesterdayByNow: read.value ? read.value.yesterday : null, reason: read.reason });
    }
    return { since: new Date(start).toISOString(), countedAt: new Date(now).toISOString(), items };
}

async function databaseSize(prisma) {
    // Unlike an indexed count, sizing walks the database files. Give only
    // this shared ten-minute sample the same bound as the reachability probe.
    const [[row]] = await limited(prisma, [prisma.$queryRaw`
        SELECT pg_database_size(current_database())::float8 AS size,
               (SELECT count(*) FROM pg_stat_activity WHERE datname = current_database())::int AS connections,
               current_setting('max_connections')::int AS allowed`], 3000);
    return { sizeBytes: Number(row.size), connections: Number(row.connections), maxConnections: Number(row.allowed) };
}

async function webhookQueue(prisma) {
    const [waiting, failedLastDay] = await limited(prisma, [
        prisma.webhookDelivery.count({ where: { status: { in: ['PENDING', 'RETRYING'] } } }),
        prisma.webhookDelivery.count({ where: { status: 'FAILED', createdAt: { gte: new Date(Date.now() - DAY) } } }),
    ]);
    return { key: 'webhooks', label: 'Messages to business systems', waiting, failedLastDay };
}

function createSystemView() {
    const readActivity = cached(60_000, activity);
    const readSize = cached(600_000, databaseSize);
    const readQueue = cached(60_000, webhookQueue);

    async function build(app) {
        const prisma = app.get('prisma');
        const started = performance.now();
        const ping = await part('database.ping', 'The database did not answer.', async () => {
            await limited(prisma, [prisma.$queryRaw`SELECT 1`], 3000);
            return Math.round(performance.now() - started);
        });
        const reachable = ping.value !== null;
        const skipped = { value: null, reason: 'The database did not answer.' };
        const [size, queue, live, providers] = await Promise.all([
            reachable ? part('database.size', 'The database did not say.', () => readSize(prisma)) : skipped,
            reachable ? part('queue.webhooks', 'The queue could not be counted.', () => readQueue(prisma)) : skipped,
            reachable ? part('activity', 'The counts could not be read.', () => readActivity(prisma)) : skipped,
            part('providers', 'The list could not be read.', () => listProviders({ failover: app.get('paymentFailoverService'), smsService: app.get('smsService') })),
        ]);
        const scheduler = app.get('scheduler');
        const jobs = await part('jobs', 'The job scheduler did not answer.', async () => scheduler.getJobStatus());
        const online = await part('connected', 'Live connections are not running on this server.', async () => connected(app.get('socketio'), app.get('wsBridge')));
        const redis = app.get('redisStatus');
        return {
            generatedAt: new Date().toISOString(),
            server: server(),
            requests: requests(),
            database: { reachable, pingMillis: ping.value, reason: ping.reason, details: size },
            cache: { state: typeof redis === 'function' ? redis() : null },
            jobs, queue, connected: online, activity: live, providers,
        };
    }

    const readOverview = cached(10_000, build);

    async function getOverview(req, res) {
        res.set('Cache-Control', 'private, no-store');
        try {
            return res.json({ success: true, data: await readOverview(req.app) });
        } catch (err) {
            logger.error({ err }, '[system-view] overview failed');
            return res.status(500).json({ success: false, message: 'The system overview could not be read. Try again.' });
        }
    }

    return { getOverview };
}

module.exports = { ...createSystemView(), createSystemView };
