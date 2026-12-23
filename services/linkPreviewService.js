// =============================================================================
// LINK PREVIEW SERVICE — Phase UI-3 (2026-05-26)
//
// Server-side Open Graph metadata fetcher with persistent caching. Avoids
// client-side CORS, dedupes across users, and respects a 24h TTL via the
// LinkPreviewCache table.
//
// Public API:
//   • fetch(url)               — returns cached metadata or fetches fresh
//   • normaliseUrl(url)        — strips tracking params for stable hashing
//   • _hashUrl(url)            — sha256 of normalised URL
//
// Failure model:
//   • Network/timeout errors are cached as { status: 'FAILED' } for 1 hour
//     so we don't hammer dead URLs on every chat scroll.
//   • The cache row's `status` column lets the caller distinguish OK from
//     FAILED on read; the FE can choose to render a plain link if FAILED.
// =============================================================================

const logger = require('../src/config/logger');
const crypto = require('crypto');
const { safeWebFetch, checkUrl, RefusedUrlError } = require('./safeWebFetch');
const { readPageMetadata, webUrlOrNull } = require('./pageMetadata');

const CACHE_TTL_OK_MS     = 24 * 60 * 60 * 1000; // 24h for successful fetches
const CACHE_TTL_FAIL_MS   = 60 * 60 * 1000;      //  1h for failures (retry sooner)
const FETCH_TIMEOUT_MS    = 6000;                // hard 6s budget per URL
const MAX_HTML_BYTES      = 1024 * 1024;         // YouTube puts its metadata 830 KB into the page
const USER_AGENT          = 'AzamanLinkPreviewBot/1.0 (+https://azaman.me)';

const HTML_TYPES          = new Set(['text/html', 'application/xhtml+xml']);

const isOk = (status) => status >= 200 && status < 300;

class LinkPreviewService {
    // `fetchOptions` lets a test stand in for the network (see safeWebFetch).
    constructor(prisma, fetchOptions = {}) {
        this.prisma = prisma;
        this._fetchOptions = fetchOptions;
    }

    // ── Public ────────────────────────────────────────────────────────────────

    async fetch(url) {
        if (!url || typeof url !== 'string') {
            return null;
        }
        const normalised = this.normaliseUrl(url);
        if (!normalised) return null;
        const urlHash = this._hashUrl(normalised);

        // Cache lookup
        const cached = await this.prisma.linkPreviewCache.findUnique({
            where: { urlHash }
        });
        const now = Date.now();
        if (cached && cached.expiresAt.getTime() > now) {
            return this._toPayload(cached);
        }

        // Fresh fetch
        let metadata;
        try {
            metadata = await this._fetchMetadata(normalised);
        } catch (err) {
            metadata = { status: 'FAILED', error: err.message };
        }

        const expiresAt = new Date(
            now + (metadata.status === 'OK' ? CACHE_TTL_OK_MS : CACHE_TTL_FAIL_MS)
        );

        const row = await this.prisma.linkPreviewCache.upsert({
            where: { urlHash },
            create: {
                urlHash,
                url: normalised,
                title: metadata.title || null,
                description: metadata.description || null,
                image: metadata.image || null,
                favicon: metadata.favicon || null,
                siteName: metadata.siteName || null,
                status: metadata.status,
                fetchedAt: new Date(now),
                expiresAt
            },
            update: {
                url: normalised,
                title: metadata.title || null,
                description: metadata.description || null,
                image: metadata.image || null,
                favicon: metadata.favicon || null,
                siteName: metadata.siteName || null,
                status: metadata.status,
                fetchedAt: new Date(now),
                expiresAt
            }
        });

        return this._toPayload(row);
    }

    normaliseUrl(raw) {
        try {
            // Refuses what may never be asked for (other schemes and ports, a
            // password in the URL, a private address) before the cache is read.
            const u = checkUrl(raw.trim());
            // Strip the most common tracking params so two paths that differ
            // only by analytics garbage hash to the same cache row.
            const trackingParams = [
                'utm_source','utm_medium','utm_campaign','utm_term','utm_content',
                'gclid','fbclid','mc_cid','mc_eid','ref','ref_src','referrer'
            ];
            trackingParams.forEach((p) => u.searchParams.delete(p));
            // Lowercase host, drop fragment, sort search params for stability.
            u.hostname = u.hostname.toLowerCase();
            u.hash = '';
            u.searchParams.sort();
            return u.toString();
        } catch (_) {
            return null;
        }
    }

    // ── Internal ──────────────────────────────────────────────────────────────

    _hashUrl(url) {
        return crypto.createHash('sha256').update(url).digest('hex');
    }

    _toPayload(row) {
        return {
            url: row.url,
            title: row.title,
            description: row.description,
            // Rows cached before only http(s) was stored are held to it too.
            image: webUrlOrNull(row.image),
            favicon: webUrlOrNull(row.favicon),
            siteName: row.siteName,
            status: row.status,
            fetchedAt: row.fetchedAt
        };
    }

    async _fetchMetadata(url) {
        let page;
        try {
            page = await safeWebFetch(url, {
                ...this._fetchOptions,
                timeoutMs: FETCH_TIMEOUT_MS,
                maxBytes: MAX_HTML_BYTES,
                headers: {
                    'User-Agent': USER_AGENT,
                    'Accept': 'text/html,application/xhtml+xml',
                    'Accept-Language': 'en-US,en;q=0.5'
                },
                wantsBody: (status, contentType) => isOk(status) && HTML_TYPES.has(contentType)
            });
        } catch (err) {
            if (err.name === 'TimeoutError') return { status: 'TIMEOUT' };
            // A refused address looks like any other failure to the caller, so
            // the answer does not say what is on the private network. The log does.
            if (err instanceof RefusedUrlError) {
                logger.warn({ host: this._hostFrom(url), reason: err.message }, '[LinkPreview] address refused');
            }
            return { status: 'FAILED', error: err.message };
        }

        if (!isOk(page.status)) {
            return { status: page.status === 403 || page.status === 401 ? 'BLOCKED' : 'FAILED' };
        }
        if (page.body) {
            const metadata = readPageMetadata(page.body.toString('utf8'), page.url);
            return { status: 'OK', ...metadata, siteName: metadata.siteName || this._hostFrom(page.url) };
        }
        // Direct image URL — synthesise a minimal preview.
        if (page.contentType.startsWith('image/')) {
            return { status: 'OK', image: page.url, siteName: this._hostFrom(page.url) };
        }
        return { status: 'FAILED' };
    }

    _hostFrom(url) {
        try {
            return new URL(url).hostname;
        } catch (_) {
            return null;
        }
    }
}

module.exports = LinkPreviewService;
