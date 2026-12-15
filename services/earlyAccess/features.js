// services/earlyAccess/features.js
// =============================================================================
// The launch features a person can ask to be told about, and the checks on what
// they send. The list is code, not a database enum, so a new feature needs no
// migration. wallet-tools is accepted as an alias of wallet_tools.
// =============================================================================
'use strict';

const FEATURES = Object.freeze(['save', 'susu', 'bills', 'send', 'wallet_tools']);

function normaliseFeature(raw) {
    if (typeof raw !== 'string') return null;
    const key = raw.trim().toLowerCase().replace(/-/g, '_');
    return FEATURES.includes(key) ? key : null;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

/** A lower-cased email of at most 254 characters, or null. */
function normaliseEmail(raw) {
    if (typeof raw !== 'string') return null;
    const email = raw.trim().toLowerCase();
    return email.length <= 254 && EMAIL_RE.test(email) ? email : null;
}

/** A phone as an optional + and 7 to 15 digits (spaces, dashes and brackets dropped), or null. */
function normalisePhone(raw) {
    if (typeof raw !== 'string') return null;
    const compact = raw.trim().replace(/[\s\-().]/g, '');
    return /^\+?\d{7,15}$/.test(compact) ? compact : null;
}

module.exports = { FEATURES, normaliseFeature, normaliseEmail, normalisePhone };
