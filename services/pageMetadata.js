// =============================================================================
// PAGE METADATA
//
// Reads what a web page says about itself (Open Graph, Twitter card, title,
// icon). The page is written by a stranger, so it is read in one forward pass:
// a pattern that rescans the rest of the page for every unclosed tag lets a
// large page hold the server for many seconds.
// =============================================================================

const MAX_LINK_LENGTH = 2048;
const META_KEYS = new Set([
    'og:title', 'og:description', 'og:image', 'og:site_name',
    'twitter:title', 'twitter:description', 'twitter:image', 'description'
]);

const SPACE = /\s/;
const NAME_END = /[\s=>/]/;

// Reads the attributes that start at `at`. Returns them with the index just
// past the tag's closing '>', or null when the page ends first.
function _readAttributes(html, at) {
    const attrs = new Map();
    let i = at;
    while (i < html.length) {
        const c = html[i];
        if (c === '>') return { attrs, end: i + 1 };
        if (SPACE.test(c) || c === '/' || c === '=') { i += 1; continue; }

        const nameStart = i;
        while (i < html.length && !NAME_END.test(html[i])) i += 1;
        const name = html.slice(nameStart, i).toLowerCase();
        while (i < html.length && SPACE.test(html[i])) i += 1;

        let value = '';
        if (html[i] === '=') {
            i += 1;
            while (i < html.length && SPACE.test(html[i])) i += 1;
            const quote = html[i];
            if (quote === '"' || quote === "'") {
                const close = html.indexOf(quote, i + 1);
                if (close === -1) return null;
                value = html.slice(i + 1, close);
                i = close + 1;
            } else {
                const valueStart = i;
                while (i < html.length && html[i] !== '>' && !SPACE.test(html[i])) i += 1;
                value = html.slice(valueStart, i);
            }
        }
        if (!attrs.has(name)) attrs.set(name, value);
    }
    return null;
}

// Yields each <meta>, <link> and <title>, skipping comments, scripts and styles.
function* _headTags(html) {
    const opening = /<(!--|(?:meta|link|title|script|style)(?=[\s/>]))/gi;
    let match;
    while ((match = opening.exec(html))) {
        const name = match[1].toLowerCase();
        if (name === '!--') {
            const close = html.indexOf('-->', opening.lastIndex);
            if (close === -1) return;
            opening.lastIndex = close + 3;
            continue;
        }
        const read = _readAttributes(html, opening.lastIndex);
        if (!read) return;
        opening.lastIndex = read.end;
        if (name === 'meta' || name === 'link') {
            yield { name, attr: (key) => read.attrs.get(key) || '' };
            continue;
        }
        const closing = new RegExp(`</${name}`, 'gi');
        closing.lastIndex = read.end;
        const close = closing.exec(html);
        if (!close) return;
        opening.lastIndex = closing.lastIndex;
        if (name === 'title') yield { name, text: html.slice(read.end, close.index) };
    }
}

const NAMED_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

function _decodeEntities(value) {
    return value.replace(/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|(amp|lt|gt|quot|apos|nbsp));/gi, (whole, dec, hex, named) => {
        if (named) return NAMED_ENTITIES[named.toLowerCase()];
        const code = dec ? parseInt(dec, 10) : parseInt(hex, 16);
        const isSurrogate = code >= 0xd800 && code <= 0xdfff;
        return code <= 0x10ffff && !isSurrogate ? String.fromCodePoint(code) : whole;
    });
}

// Plain text from a page: entities decoded, control characters gone (the
// database refuses a NUL), length bounded without splitting a character.
function _cleanText(value, max) {
    if (!value) return null;
    const plain = _decodeEntities(value)
        // eslint-disable-next-line no-control-regex
        .replace(/[\u0000-\u001f\u007f]+/g, ' ')
        .trim();
    if (plain.length <= max) return plain || null;
    return Array.from(plain.slice(0, max * 2)).slice(0, max).join('');
}

// The value when it is an http(s) address, else null. The app loads and opens
// what it is given, so javascript:, data:, file: and the like are dropped.
function webUrlOrNull(value) {
    return typeof value === 'string' && value.length <= MAX_LINK_LENGTH && /^https?:\/\//i.test(value)
        ? value
        : null;
}

function _absoluteWebUrl(value, baseUrl) {
    const clean = _cleanText(value, MAX_LINK_LENGTH + 1);
    if (!clean) return null;
    try {
        return webUrlOrNull(new URL(clean, baseUrl).href);
    } catch (_) {
        return null;
    }
}

// The first value of each kind wins. Anything the page does not say is null.
function readPageMetadata(html, baseUrl) {
    const meta = new Map();
    let title = null;
    let favicon = null;
    for (const tag of _headTags(html)) {
        if (tag.name === 'title') {
            title = title || tag.text;
        } else if (tag.name === 'link') {
            const rel = tag.attr('rel').toLowerCase().split(/\s+/);
            if (rel.includes('icon') || rel.includes('apple-touch-icon')) favicon = favicon || tag.attr('href');
        } else {
            const key = (tag.attr('property') || tag.attr('name')).toLowerCase();
            if (META_KEYS.has(key) && !meta.get(key)) meta.set(key, tag.attr('content'));
        }
    }
    const text = (key, max) => _cleanText(meta.get(key), max);
    const link = (key) => _absoluteWebUrl(meta.get(key), baseUrl);
    return {
        title: text('og:title', 300) || text('twitter:title', 300) || _cleanText(title, 300),
        description: text('og:description', 1000) || text('twitter:description', 1000) || text('description', 1000),
        image: link('og:image') || link('twitter:image'),
        favicon: _absoluteWebUrl(favicon, baseUrl),
        siteName: text('og:site_name', 120)
    };
}

module.exports = { readPageMetadata, webUrlOrNull };
