/**
 * The whole server with every one of its routes, for tests that knock on all
 * doors. The routes come from the server's own table (src/routes/index.js), so
 * a door added tomorrow is knocked on tomorrow. Nothing outside this machine
 * can be reached while it is up.
 */
const http = require('node:http');
const net = require('node:net');

const LOCAL = new Set(['127.0.0.1', 'localhost', '::1']);

/** No request may leave this machine: price feeds, payment and SMS providers included. */
function closeTheOutside() {
    const connect = net.Socket.prototype.connect;
    net.Socket.prototype.connect = function guarded(...args) {
        const first = Array.isArray(args[0]) ? args[0][0] : args[0];
        const host = typeof first === 'object' && first ? first.host : typeof args[1] === 'string' ? args[1] : 'localhost';
        if (host && !LOCAL.has(host)) {
            process.nextTick(() => this.destroy(new Error(`outside is closed in this test: ${host}`)));
            return this;
        }
        return connect.apply(this, args);
    };
    return () => { net.Socket.prototype.connect = connect; };
}

/** Every router remembers the path each of its parts was mounted at. */
function rememberMounts() {
    const Router = require('router');
    const { use } = Router.prototype;
    Router.prototype.use = function remembered(path, ...rest) {
        const from = this.stack.length;
        const out = use.call(this, path, ...rest);
        const at = typeof path === 'string' || (Array.isArray(path) && typeof path[0] === 'string') ? path : '';
        for (const layer of this.stack.slice(from)) layer.mountedAt = at;
        return out;
    };
    return () => { Router.prototype.use = use; };
}

function doorsOf(app) {
    const doors = new Map();
    const walk = (router, at) => {
        for (const layer of router.stack) {
            if (layer.route) {
                for (const method of Object.keys(layer.route.methods)) {
                    for (const path of [].concat(layer.route.path)) {
                        const full = `${at}${path === '/' ? '' : path}` || '/';
                        doors.set(`${method.toUpperCase()} ${full}`, { method: method.toUpperCase(), path: full });
                    }
                }
            } else if (layer.handle?.stack) {
                for (const mount of [].concat(layer.mountedAt ?? '')) walk(layer.handle, at + (mount === '/' ? '' : mount));
            }
        }
    };
    walk(app.router, '');
    return [...doors.values()].filter((door) => door.method !== '_ALL');
}

/** `{ app, doors, knock, close }` */
async function openEveryDoor(db) {
    const open = closeTheOutside();
    const forget = rememberMounts();
    const express = require('express');
    const { mountRoutes } = require('../../src/routes/index');
    const pass = (req, res, next) => next();
    const { registerServices } = require('../../src/services/registry');
    const { replyErrorGuard } = require('../../src/middleware/replyErrorGuard');
    const app = express();
    app.set('prisma', db);
    const nobody = { to: () => nobody, in: () => nobody, emit: () => true, fetchSockets: async () => [], disconnectSockets: () => {} };
    app.set('socketio', nobody);
    const notificationService = { sendNotification: async () => {} };
    app.set('notificationService', notificationService);
    registerServices(app, { prisma: db, io: nobody, notificationService, marketOracle: {}, gatewayService: {}, tatumService: null, emailService: {}, smsService: {} });
    app.use(replyErrorGuard);
    app.use(express.json());
    mountRoutes(app, {
        authLimiter: pass, sessionLimiter: pass, financialLimiter: pass, businessMoneyLimiter: pass,
        generalLimiter: pass, tillLiveLimiter: pass, webhookLimiter: pass,
    });
    forget();
    app.use((req, res) => res.status(404).json({ code: 'NO_SUCH_DOOR' }));
    app.use((err, req, res, next) => (res.headersSent ? next(err) : res.status(err.status || 500).json({ code: 'THREW', message: err.message })));
    const server = await new Promise((done) => { const s = http.createServer(app).listen(0, '127.0.0.1', () => done(s)); });
    const { port } = server.address();

    /** One request; answers `{ status, body }`. A stream is cut after its first words. */
    const knock = (method, path, { token, body, headers } = {}) => new Promise((done) => {
        const sent = body === undefined ? null : Buffer.from(JSON.stringify(body));
        const req = http.request({
            host: '127.0.0.1', port, method, path,
            headers: {
                ...(token ? { Authorization: `Bearer ${token}` } : {}),
                ...(sent ? { 'Content-Type': 'application/json', 'Content-Length': sent.length } : {}),
                ...headers,
            },
        }, (res) => {
            const parts = [];
            const end = () => done({ status: res.statusCode, headers: res.headers, body: Buffer.concat(parts).toString() });
            res.on('data', (part) => {
                parts.push(part);
                if (/event-stream/.test(res.headers['content-type'] || '')) { end(); req.destroy(); }
            });
            res.on('end', end);
            res.on('error', () => {});
        });
        req.setTimeout(15000, () => { done({ status: 0, headers: {}, body: 'no answer in 15 s' }); req.destroy(); });
        req.on('error', (error) => done({ status: 0, headers: {}, body: error.message }));
        req.end(sent);
    });

    return {
        app,
        doors: doorsOf(app),
        knock,
        close: async () => { server.closeAllConnections?.(); await new Promise((done) => { server.close(done); }); open(); },
    };
}

/** `/a/:id/b` → `/a/1/b` with the ids given by name, or one value for all. */
const fill = (path, value = '1', named = {}) => path.replace(/:([A-Za-z0-9_]+)(\([^)]*\))?/g, (_, name) => named[name] ?? value);

module.exports = { openEveryDoor, fill };
