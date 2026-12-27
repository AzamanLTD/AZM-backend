// src/middleware/replyErrorGuard.js
// =============================================================================
// Keeps the text of internal errors out of replies.
//
// Many handlers answer a failure with the error's own message. When we wrote
// that message it is meant to be read ("Insufficient balance."). When the
// database client, Node or a network library wrote it, it names tables,
// columns, files and hosts. This is mounted once, ahead of every route, and
// looks at the text of each JSON reply with a 4xx or 5xx status:
//
//   • text a library wrote is replaced by PLAIN_MESSAGE and written in full to
//     the log with the request id the client also receives (X-Request-Id);
//   • everything else is sent as it was: our own messages, `code` fields, the
//     status, and all other data.
//
// The rule is a list of what those libraries say, not a list of what we say,
// so a new message of ours is never swallowed. __tests__/reply-error-guard
// checks every message written in this codebase against it.
// =============================================================================

const logger = require('../config/logger');
const { withoutQueryValues } = require('../observability/queryText');

const PLAIN_MESSAGE = 'Something went wrong. Please try again.';

const LIBRARY_TEXT = [
    // ── Prisma and PostgreSQL ────────────────────────────────────────────────
    /prisma/i,
    /\binvocation( in|:)\s*\n/,
    /raw query failed/i,
    /does not exist in the current database/i,
    /\b(relation|column|table|type|function|schema|role|database|index|sequence) "[^"]+"( of relation "[^"]+")? (does not exist|already exists)/i,
    /\bcolumn [\w".]+ does not exist/i,
    /constraint (failed|violated) on the/i,
    /\bviolates [\w-]+( [\w-]+)? constraint/i,
    /null value in column/i,
    /duplicate key value/i,
    /invalid input (syntax|value) for/i,
    /syntax error at or near/i,
    /permission denied for (table|relation|schema|sequence|database)/i,
    /can't reach database server/i,
    /connection pool/i,
    /server has closed the connection|connection terminated|terminating connection/i,
    /too many (database )?(clients|connections)|remaining connection slots/i,
    /transaction (api error|already closed|id is invalid)|unable to start a transaction/i,
    /deadlock detected|write conflict or a deadlock|could not serialize access/i,
    /canceling statement|current transaction is aborted/i,
    /an operation failed because it depends on/i,
    /no record was found for|record to (update|delete) (not found|does not exist)/i,
    /\b(argument|field) `[^`]+`/i,

    // ── JavaScript and Node ──────────────────────────────────────────────────
    /cannot (read|set) propert(y|ies) of (undefined|null)/i,
    /cannot (destructure|convert undefined or null|mix bigint|convert a bigint)/i,
    /cannot access '[^']+' before initialization/i,
    /cannot find module/i,
    /^[\w.$()[\]]+ is not (a function|a constructor|iterable|defined)\b/i,
    /\bis not iterable\b/i,
    /^unexpected (token|end of json|non-whitespace|end of input)/i,
    /in json at position|is not valid json/i,
    /maximum call stack|converting circular structure|assignment to constant variable/i,
    /do not know how to serialize a bigint/i,
    /^invalid (time value|array length)/i,
    /\[DecimalError\]/,
    /the "[^"]+" argument must be/i,
    /\n\s+at \S/,
    /node_modules[\\/]|\/opt\/render\/|\.(js|cjs|mjs|ts):\d+/i,

    // ── Files, network, Redis and HTTP clients ───────────────────────────────
    /\bE(CONNREFUSED|CONNRESET|CONNABORTED|TIMEDOUT|NOTFOUND|AI_AGAIN|PIPE|NOENT|ACCES|PERM|MFILE|HOSTUNREACH|NETUNREACH|ADDRINUSE|PROTO)\b/,
    /getaddrinfo|socket hang up|^fetch failed|request failed with status code|^network error$/i,
    /timeout of \d+ ?ms exceeded|\b(this|the) operation was aborted/i,
    /max retries per request|max requests limit exceeded|^(WRONGTYPE|NOSCRIPT|READONLY|LOADING) /i,
    /self[- ]signed certificate|unable to verify the first certificate|certificate has expired/i,
    /\b(postgres(ql)?|rediss?|mongodb|amqp):\/\//i,
];

// On a 5xx only: an unset server setting named in a sentence
// ("SOME_API_KEY is not set"). A 4xx may name a field or a code.
const SETTING_NAME = /\b[A-Z][A-Z0-9]*(_[A-Z0-9]+)+\b\)?\s+((is |are )?(not set|not configured|unset|missing|required)|must be set)\b/;

function isInternalText(text, status = 500) {
    if (typeof text !== 'string' || !text) return false;
    return LIBRARY_TEXT.some((pattern) => pattern.test(text)) || (status >= 500 && SETTING_NAME.test(text));
}

// The parts of a reply that carry an explanation. `data` and the rest are the
// person's own content and are never looked at.
const TEXT_KEYS = new Set(['message', 'error', 'errors', 'detail', 'details', 'reason', 'cause', 'stack']);

const isPlainObject = (value) => {
    if (value === null || typeof value !== 'object') return false;
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
};

// Returns the same value when there is nothing to change, else a copy with the
// internal text replaced. The original is never altered: a handler may still
// hold it. Each replaced text is pushed to `found`.
function _clean(value, status, found, depth = 0) {
    if (typeof value === 'string') {
        if (!isInternalText(value, status)) return value;
        found.push(value);
        return PLAIN_MESSAGE;
    }
    if (depth > 4) return value;
    if (value instanceof Error) {
        // An error object serialises to its own properties, and Prisma's carry
        // `meta`, which names the model and the column.
        if (!isInternalText(value.message, status) && !isInternalText(value.name, status)) return value;
        found.push(value.stack || value.message);
        return PLAIN_MESSAGE;
    }
    if (Array.isArray(value)) {
        const copy = value.map((item) => _clean(item, status, found, depth + 1));
        return copy.some((item, i) => item !== value[i]) ? copy : value;
    }
    if (!isPlainObject(value)) return value;
    let copy = null;
    for (const [key, item] of Object.entries(value)) {
        // Inside an explanation every string is one; at the top only TEXT_KEYS are.
        if (depth === 0 ? !TEXT_KEYS.has(key) : key === 'code') continue;
        const cleaned = _clean(item, status, found, depth + 1);
        if (cleaned !== item) {
            copy = copy || { ...value };
            copy[key] = cleaned;
        }
    }
    return copy || value;
}

// The user name and password in a connection address are not for the log either.
const _forLog = (text) => withoutQueryValues(text).replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, '$1***@');

function replyErrorGuard(req, res, next) {
    const sendJson = res.json.bind(res);
    res.json = (body) => {
        const status = res.statusCode;
        if (!(status >= 400)) return sendJson(body);
        const found = [];
        const cleaned = _clean(body, status, found);
        if (found.length > 0) {
            logger[status >= 500 ? 'error' : 'warn']({
                method: req.method,
                path: (req.originalUrl || req.url || '').split('?')[0],
                status,
                internalText: found.map(_forLog),
            }, 'Internal error text kept out of a reply');
        }
        return sendJson(cleaned);
    };
    next();
}

module.exports = { replyErrorGuard, isInternalText, PLAIN_MESSAGE };
