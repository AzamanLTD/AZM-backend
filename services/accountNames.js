const { randomBytes } = require('node:crypto');
const { refusalFor, PERSON } = require('./names/namePolicy');

// Handles remain searchable identifiers, independent of the editable name.
// Never copy email addresses or Apple relay identifiers into them.
function automaticHandle() {
    return 'member_' + randomBytes(6).toString('hex');
}

// The member has not picked a username yet.
const isAutomaticHandle = (handle) => /^member_[0-9a-f]{12}$/.test(handle);

/**
 * The first display name of an account: what the provider calls the person,
 * else their email's words, else null (people then see the handle). A name that
 * reads as Azaman staff is passed over, never an error: sign-up must work.
 * `ours` is for an account that is really staff.
 */
function accountName(providerName, email, { ours = false } = {}) {
    const allowed = (name) => (ours || !refusalFor(name, PERSON) ? name : null);
    const provided = typeof providerName === 'string' ? providerName.trim().replace(/\s+/g, ' ') : '';
    const name = provided.slice(0, 50).replace(/[\uD800-\uDBFF]$/, '');
    if (name && !provided.includes('@') && allowed(name)) return name;
    const [local, domain] = email.toLowerCase().split('@');
    if (domain === 'privaterelay.appleid.com') return null;
    const words = local.split('+')[0].replace(/\d+$/, '').split(/[._-]+/);
    if (!words.every(word => /^[a-z]{2,16}$/.test(word)) || words.length > 3) return null;
    return allowed(words.map(word => word[0].toUpperCase() + word.slice(1)).join(' '));
}

module.exports = { automaticHandle, isAutomaticHandle, accountName };
