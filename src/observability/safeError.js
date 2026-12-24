'use strict';
// =============================================================================
// One short line that says why something failed, safe to show to an admin.
//
// Error messages from drivers and providers can carry a host name, a key, a
// phone number or an email. This keeps the useful words and masks the rest.
// Pure, no imports beyond the span scrubber.
// =============================================================================
const { scrubString } = require('./spanScrubber');

const MAX = 160;
const URL = /\b[a-z][a-z0-9+.-]*:\/\/\S+/gi;
// Three or more dotted labels: db.region.provider.tech, 10.0.0.1, with a port.
const HOST = /\b[a-z0-9_-]+(?:\.[a-z0-9_-]+){2,}(?:`?:`?\d+)?/gi;
// A long unbroken run holding both letters and digits is treated as a key.
const KEY = /\b(?=[\w-]*\d)(?=[\w-]*[A-Za-z])[\w-]{20,}\b/g;

/** @param {unknown} err @returns {string|null} */
function safeError(err) {
    if (err === null || err === undefined) return null;
    const raw = String((typeof err === 'object' && err.message) || err);
    // Prisma puts the source line first and the reason last.
    const lines = raw.split('\n').map((line) => line.trim()).filter(Boolean);
    // Keys go first: masking digit runs would split a key and leave half of it.
    const text = scrubString((lines[lines.length - 1] || 'No message')
        .replace(URL, '[address]').replace(KEY, '[hidden]').replace(HOST, '[address]'));
    return text.length > MAX ? `${text.slice(0, MAX - 1)}…` : text;
}

module.exports = { safeError };
