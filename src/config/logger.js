/**
 * Structured logging with Pino.
 *
 * Replaces console.log / console.error / console.warn across the codebase.
 * In production: emits JSON lines (for log aggregation — Datadog, Loki, etc.).
 * In development: pretty-prints with colorized output via pino-pretty.
 *
 * Usage:
 *   logger.info({ userId, action: 'deposit', amount }, 'Deposit processed');
 *   logger.error({ err, userId }, 'Withdrawal failed');
 *   logger.warn({ poolName, balance, threshold }, 'Fiat pool low');
 *   logger.debug({ reqId, method, path }, 'Incoming request');
 *
 * Sensitive fields are auto-redacted: password, token, secret, otp, pin.
 */

const pino = require('pino');
const { getRequestId } = require('../../middleware/requestId');

// An error from an HTTP client carries the whole exchange: request headers
// (provider keys), bodies (customer details) and live sockets. Written out it
// is one line of 15 KB or more. Keep what explains the failure: which call,
// what came back, and the stack.
const HTTP_CLIENT_FIELDS = ['config', 'request', 'response'];
function serializeError(err) {
    const out = pino.stdSerializers.err(err);
    if (!out || typeof out !== 'object' || out === err) return out;
    for (const field of HTTP_CLIENT_FIELDS) delete out[field];
    if (Array.isArray(err.aggregateErrors || err.errors)) {
        const inner = err.aggregateErrors || err.errors;
        if (inner.every((e) => e instanceof Error)) {
            delete out.errors;
            out.aggregateErrors = inner.map(serializeError);
        }
    }
    if (err.isAxiosError || (err.config && err.config.url)) {
        const { method, url, baseURL } = err.config || {};
        let target = null;
        try {
            const { host, pathname } = new URL(url || '', baseURL || undefined);
            target = host + pathname; // no query: it can hold keys or phone numbers
        } catch (_) { /* a relative or missing address adds nothing */ }
        out.http = {
            method: method ? String(method).toUpperCase() : undefined,
            target,
            status: err.response?.status ?? err.status ?? null,
        };
    }
    return out;
}

const isProduction = process.env.NODE_ENV === 'production';
const isTest = process.env.NODE_ENV === 'test';

const logger = pino({
    level: process.env.LOG_LEVEL || (isTest ? 'silent' : (isProduction ? 'info' : 'debug')),
    redact: {
        paths: [
            'password',
            'token',
            'secret',
            'otp',
            'pin',
            '*.password',
            '*.token',
            '*.secret',
            '*.otp',
            '*.pin',
            'req.headers.authorization',
            'req.headers.cookie',
            'req.body.password',
            'req.body.token',
            'req.body.otp',
            'req.body.pin',
        ],
        censor: '[REDACTED]',
    },
    transport: (!isProduction && !isTest)
        ? { target: 'pino-pretty', options: { colorize: true, translateTime: 'SYS:HH:MM:ss', ignore: 'pid,hostname' } }
        : undefined,
    mixin() {
        const requestId = getRequestId();
        return requestId ? { requestId } : {};
    },
    serializers: {
        err: serializeError,
        error: serializeError,
        req: (req) => ({
            method: req.method,
            url: req.url,
            remoteAddress: req.remoteAddress,
        }),
        res: (res) => ({
            statusCode: res.statusCode,
        }),
    },
});

module.exports = logger;
module.exports.logger = logger;
module.exports.serializeError = serializeError;
