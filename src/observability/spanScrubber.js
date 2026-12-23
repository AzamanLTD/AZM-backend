'use strict';
// =============================================================================
// Span scrubber.
//
// Nothing that identifies a person, moves money or grants access may leave the
// process in a trace. This module is pure (no OpenTelemetry imports) so it can
// be tested on its own and loaded cheaply.
//
// Two layers:
//   1. By key: any attribute whose name looks sensitive is replaced outright.
//   2. By value: whatever stays is still searched for emails, phone numbers,
//      bearer tokens, JWTs, long digit runs (cards, accounts) and URL query
//      strings, and those parts are masked.
// SQL text keeps its shape but loses every literal.
// =============================================================================

const REDACTED = '[redacted]';

// Matched against the lower-cased attribute key.
const SENSITIVE_KEY =
    /(authori[sz]ation|cookie|set-cookie|token|jwt|bearer|secret|password|passwd|passcode|pin\b|otp|totp|mfa|credential|api[._-]?key|private[._-]?key|signature|idempotency|nonce|session|csrf|xsrf|phone|msisdn|mobile|email|e-mail|address|\bname\b|first[._-]?name|last[._-]?name|surname|birth|dob|national|passport|ssn|card|cvv|cvc|iban|account[._-]?(number|no|num)|momo|wallet|amount|balance|price|total|fee|cost|payout|payment|usdc|cedi|ghs|currency[._-]?value|salary|tip|body|payload|user[._-]?id|customer|merchant[._-]?id|enduser|client[._-]?ip|net\.peer\.ip|net\.sock\.peer\.addr|network\.peer\.address|x-forwarded|geo|latitude|longitude|location)/;

// Header attributes are dropped wholesale, whatever the header is.
const HEADER_KEY = /^(http\.(request|response)\.header\.|http\.(request|response)_content|http\.(request|response)\.body)/;

const URL_KEYS = new Set([
    'url.full', 'http.url', 'http.target', 'url.path', 'url.query', 'http.route',
    'http.client_ip', 'url.original',
]);
const SQL_KEYS = new Set(['db.statement', 'db.query.text', 'db.operation.query']);

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const JWT = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g;
const BEARER = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi;
// +233 24 123 4567, 0244123456, (024) 412-3456: 7 or more digits, optionally spaced.
const LONG_DIGITS = /\+?\d(?:[\s().-]?\d){6,}/g;
const LONG_HEX = /\b[A-Fa-f0-9]{32,}\b/g;

function scrubString(value) {
    if (typeof value !== 'string' || value.length === 0) return value;
    return value
        .replace(JWT, REDACTED)
        .replace(BEARER, '$1 ' + REDACTED)
        .replace(EMAIL, REDACTED)
        .replace(LONG_HEX, REDACTED)
        .replace(LONG_DIGITS, REDACTED);
}

function scrubUrl(value) {
    if (typeof value !== 'string' || value.length === 0) return value;
    let out = value;
    const hash = out.indexOf('#');
    if (hash >= 0) out = out.slice(0, hash);
    const q = out.indexOf('?');
    if (q >= 0) out = out.slice(0, q) + '?' + REDACTED;
    // user:password@host
    out = out.replace(/\/\/[^/@\s]+@/, '//' + REDACTED + '@');
    return scrubString(out);
}

function scrubSql(value) {
    if (typeof value !== 'string' || value.length === 0) return value;
    return value
        .replace(/'(?:[^']|'')*'/g, "'?'")
        .replace(/(?<![$\w.])\d+(?:\.\d+)?\b/g, '?');
}

function scrubValue(key, value) {
    if (typeof value === 'string') {
        if (URL_KEYS.has(key) || key.startsWith('url.')) return scrubUrl(value);
        if (SQL_KEYS.has(key)) return scrubString(scrubSql(value));
        return scrubString(value);
    }
    if (Array.isArray(value)) return value.map((v) => (typeof v === 'string' ? scrubString(v) : v));
    return value;
}

/** Returns a new attribute object that is safe to export. */
function scrubAttributes(attributes) {
    const out = {};
    if (!attributes || typeof attributes !== 'object') return out;
    for (const key of Object.keys(attributes)) {
        const lower = key.toLowerCase();
        if (HEADER_KEY.test(lower)) continue;
        // Route templates and SQL keep their key even though "location"/"address"
        // style patterns might otherwise match nearby words.
        // A bare query string or fragment is never safe to keep.
        if (lower === 'url.query' || lower === 'url.fragment' || lower === 'http.query') {
            out[key] = REDACTED;
            continue;
        }
        if (URL_KEYS.has(lower) || SQL_KEYS.has(lower)) {
            out[key] = scrubValue(lower, attributes[key]);
            continue;
        }
        if (SENSITIVE_KEY.test(lower)) {
            out[key] = REDACTED;
            continue;
        }
        out[key] = scrubValue(lower, attributes[key]);
    }
    return out;
}

/** Returns a shallow copy of a finished span with every free-text field scrubbed. */
function scrubSpan(span) {
    const copy = Object.create(Object.getPrototypeOf(span));
    for (const k of Object.keys(span)) copy[k] = span[k];
    // Some SDK versions expose these as own data properties, some as getters.
    const pick = (name) => span[name];
    const define = (name, value) => Object.defineProperty(copy, name, { value, enumerable: true, configurable: true, writable: true });

    define('name', scrubString(pick('name')));
    define('attributes', scrubAttributes(pick('attributes')));
    define('events', (pick('events') || []).map((e) => ({
        ...e,
        name: scrubString(e.name),
        attributes: scrubAttributes(e.attributes),
    })));
    define('links', (pick('links') || []).map((l) => ({ ...l, attributes: scrubAttributes(l.attributes) })));
    const status = pick('status');
    if (status) define('status', { ...status, message: status.message ? scrubString(status.message) : status.message });
    return copy;
}

module.exports = { REDACTED, scrubAttributes, scrubSpan, scrubString, scrubUrl, scrubSql };
