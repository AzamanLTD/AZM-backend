// =============================================================================
// SAFE WEB FETCH
//
// Reads a page whose address was typed by a person, without letting that
// address point the server at itself, at its private network or at a cloud
// metadata service. Anything that fetches a user-supplied URL goes through
// here.
//
//   • http and https on their own ports (80, 443), no user name or password.
//   • The host is resolved once. If ANY address it has is not a public one the
//     request is refused, and the connection is made only to the addresses that
//     were checked, so the name cannot change between the check and the
//     connection.
//   • Redirects are followed by hand, each hop checked the same way, up to
//     MAX_REDIRECTS.
//   • One deadline covers name lookup, every hop and the body. The body is read
//     up to a byte limit, counted after decompression.
// =============================================================================

const dns = require('dns');
const http = require('http');
const https = require('https');
const net = require('net');
const zlib = require('zlib');

const MAX_REDIRECTS = 3;
const MAX_URL_LENGTH = 2048;

// ── Which addresses are public ───────────────────────────────────────────────
const _blockList = (family, ranges) => {
    const list = new net.BlockList();
    ranges.forEach(([address, prefix]) => list.addSubnet(address, prefix, family));
    return list;
};

const NOT_PUBLIC_V4 = _blockList('ipv4', [
    ['0.0.0.0', 8],        // "this" network
    ['10.0.0.0', 8],       // private
    ['100.64.0.0', 10],    // carrier-grade NAT (and Alibaba's metadata address)
    ['127.0.0.0', 8],      // loopback
    ['168.63.129.16', 32], // Azure's platform address
    ['169.254.0.0', 16],   // link-local, cloud metadata included
    ['172.16.0.0', 12],    // private
    ['192.0.0.0', 24],     // protocol assignments (Oracle's metadata address)
    ['192.0.2.0', 24],     // documentation
    ['192.88.99.0', 24],   // 6to4 relay
    ['192.168.0.0', 16],   // private
    ['198.18.0.0', 15],    // benchmarking
    ['198.51.100.0', 24],  // documentation
    ['203.0.113.0', 24],   // documentation
    ['224.0.0.0', 4],      // multicast
    ['240.0.0.0', 4],      // reserved and broadcast
]);

// Public IPv6 is 2000::/3 only. Loopback, unique-local, link-local, multicast,
// IPv4-mapped and the NAT64 prefixes all lie outside it, so they are refused
// without being listed. These are the ranges inside it that are not public, or
// that carry an IPv4 address of the sender's choosing.
const GLOBAL_V6 = _blockList('ipv6', [['2000::', 3]]);
const NOT_PUBLIC_V6 = _blockList('ipv6', [
    ['2001::', 23],    // protocol assignments, Teredo included
    ['2001:db8::', 32], // documentation
    ['2002::', 16],    // 6to4
    ['3fff::', 20],    // documentation
]);

function isPublicAddress(address) {
    if (typeof address !== 'string' || address.includes('%')) return false;
    const family = net.isIP(address);
    if (family === 4) return !NOT_PUBLIC_V4.check(address, 'ipv4');
    if (family === 6) return GLOBAL_V6.check(address, 'ipv6') && !NOT_PUBLIC_V6.check(address, 'ipv6');
    return false;
}

// ── Which URLs may be asked for ──────────────────────────────────────────────
class RefusedUrlError extends Error {
    constructor(reason) {
        super(reason);
        this.name = 'RefusedUrlError';
    }
}

const _bareHost = (url) => url.hostname.replace(/^\[|\]$/g, '');

// The checks that need no name lookup. Returns the parsed URL or throws
// RefusedUrlError. The URL parser has already turned the odd spellings of an
// IPv4 address (decimal, octal, hex, short) into the usual one.
function checkUrl(raw, base) {
    let url;
    try {
        url = new URL(raw, base);
    } catch (_) {
        throw new RefusedUrlError('not a URL');
    }
    if (url.href.length > MAX_URL_LENGTH) throw new RefusedUrlError('URL too long');
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new RefusedUrlError('scheme not allowed');
    if (url.username || url.password) throw new RefusedUrlError('credentials in URL');
    // `port` is empty when it is the scheme's own.
    if (url.port && url.port !== '80' && url.port !== '443') throw new RefusedUrlError('port not allowed');
    const host = _bareHost(url);
    if (!host) throw new RefusedUrlError('no host');
    if (net.isIP(host) && !isPublicAddress(host)) throw new RefusedUrlError('address not public');
    return url;
}

const _systemResolve = (host) => dns.promises.lookup(host, { all: true, verbatim: true });

// Every address the host has, or a refusal if any of them is not public.
async function _vettedAddresses(url, resolve) {
    const host = _bareHost(url);
    const family = net.isIP(host);
    if (family) return [{ address: host, family }]; // checkUrl has vetted it
    const found = await resolve(host);
    if (!Array.isArray(found) || found.length === 0) throw new Error('host has no address');
    if (!found.every(({ address }) => isPublicAddress(address))) {
        throw new RefusedUrlError('address not public');
    }
    return found.map(({ address }) => ({ address, family: net.isIP(address) }));
}

// Stands in for the name lookup the socket would do: it can only answer with
// the addresses that were vetted.
const _pinnedLookup = (addresses) => (_host, options, callback) => {
    const wanted = options.family === 4 || options.family === 6
        ? addresses.filter((a) => a.family === options.family)
        : addresses;
    if (wanted.length === 0) return callback(new Error('no vetted address of that family'));
    if (options.all) return callback(null, wanted);
    return callback(null, wanted[0].address, wanted[0].family);
};

// ── One request ──────────────────────────────────────────────────────────────
const _send = (url, addresses, { method = 'GET', headers, payload, signal, transport }) => new Promise((resolve, reject) => {
    const request = (transport || (url.protocol === 'https:' ? https : http)).request(url, {
        method,
        // A connection of its own: a pooled one could have been opened to an
        // address that was not vetted for this request.
        agent: false,
        lookup: _pinnedLookup(addresses),
        headers: { ...headers, 'Accept-Encoding': 'gzip, deflate, br' },
        signal,
    }, resolve);
    // Stays attached after the response arrives, so a late socket error can
    // never be an unhandled one.
    request.on('error', reject);
    request.end(payload);
});

const _DECODERS = {
    gzip: zlib.createGunzip,
    'x-gzip': zlib.createGunzip,
    deflate: zlib.createInflate,
    br: zlib.createBrotliDecompress,
};

// Reads up to maxBytes of the decoded body, then drops the connection.
const _readBody = (response, maxBytes, signal) => new Promise((resolve, reject) => {
    const encoding = String(response.headers['content-encoding'] || 'identity').trim().toLowerCase();
    let source = response;
    if (encoding !== 'identity' && encoding !== '') {
        const decoder = Object.hasOwn(_DECODERS, encoding) ? _DECODERS[encoding]() : null;
        if (!decoder) {
            response.destroy();
            return reject(new Error('unknown content encoding'));
        }
        source = response.pipe(decoder);
    }

    const chunks = [];
    let total = 0;
    let settled = false;
    const finish = (err) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        response.destroy();
        if (source !== response) source.destroy();
        if (err) reject(err);
        else resolve(Buffer.concat(chunks));
    };
    const onAbort = () => finish(signal.reason);

    source.on('data', (chunk) => {
        if (settled) return;
        const room = maxBytes - total;
        chunks.push(chunk.length > room ? chunk.subarray(0, room) : chunk);
        total += Math.min(chunk.length, room);
        if (total >= maxBytes) finish();
    });
    source.on('end', () => finish());
    source.on('error', finish);
    response.on('error', finish);
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
    return undefined;
});

const _isRedirect = (status) => [301, 302, 303, 307, 308].includes(status);

const _untilAborted = (promise, signal) => new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
});

/**
 * GET a user-supplied URL.
 *
 * Resolves with { url, status, contentType, body }. `url` is the address that
 * answered, after redirects. `body` is a Buffer when `wantsBody(status,
 * contentType)` says so, else null and the body is never read.
 *
 * Rejects with RefusedUrlError when the address may not be asked for, with an
 * error named TimeoutError when the deadline passes, or with the network error.
 *
 * `resolve` and `transport` exist for tests.
 */
async function safeWebFetch(rawUrl, {
    headers = {}, timeoutMs, maxBytes, wantsBody = () => true, resolve = _systemResolve, transport,
}) {
    const signal = AbortSignal.timeout(timeoutMs);
    try {
        let url = checkUrl(rawUrl);
        for (let hop = 0; ; hop += 1) {
            const addresses = await _untilAborted(_vettedAddresses(url, resolve), signal);
            const response = await _send(url, addresses, { headers, signal, transport });
            const status = response.statusCode;

            if (_isRedirect(status) && response.headers.location) {
                response.on('error', () => {});
                response.destroy();
                if (hop >= MAX_REDIRECTS) throw new Error('too many redirects');
                url = checkUrl(response.headers.location, url);
                continue;
            }

            const contentType = String(response.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
            let body = null;
            if (wantsBody(status, contentType)) {
                body = await _readBody(response, maxBytes, signal);
            } else {
                response.on('error', () => {});
                response.destroy();
            }
            return { url: url.href, status, contentType, body };
        }
    } catch (err) {
        // http reports an abort as its own AbortError; the reason is the deadline.
        if (signal.aborted) throw signal.reason;
        throw err;
    }
}

// The checks for an address a message is sent to: https only, besides the rest.
function checkPostUrl(raw) {
    const url = checkUrl(raw);
    if (url.protocol !== 'https:') throw new RefusedUrlError('scheme not allowed');
    return url;
}

/**
 * POST a message to a user-supplied https URL.
 *
 * Resolves with { status } only. The answer's body is never read, so nothing
 * the other side says can be shown to the person who chose the address.
 * A redirect is an answer like any other and is not followed.
 *
 * Rejects as safeWebFetch does.
 */
async function safeWebPost(rawUrl, payload, { headers = {}, timeoutMs, resolve = _systemResolve, transport }) {
    const signal = AbortSignal.timeout(timeoutMs);
    try {
        const url = checkPostUrl(rawUrl);
        const addresses = await _untilAborted(_vettedAddresses(url, resolve), signal);
        const body = Buffer.from(payload);
        const response = await _send(url, addresses, {
            method: 'POST', headers: { ...headers, 'Content-Length': body.length }, payload: body, signal, transport,
        });
        response.on('error', () => {});
        response.destroy();
        return { status: response.statusCode };
    } catch (err) {
        if (signal.aborted) throw signal.reason;
        throw err;
    }
}

module.exports = { safeWebFetch, safeWebPost, checkUrl, checkPostUrl, isPublicAddress, RefusedUrlError, MAX_REDIRECTS };
