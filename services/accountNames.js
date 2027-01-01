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
 * Use only a provider-supplied name. Without a safe name, the profile can
 * show the handle until its owner chooses a display name. An address and
 * its local part are private even when the address looks like a real name.
 * `ours` is for an account that is really staff.
 */
function accountName(providerName, { ours = false } = {}) {
    const provided = typeof providerName === 'string' ? providerName.trim().replace(/\s+/g, ' ') : '';
    const name = provided.slice(0, 50).replace(/[\uD800-\uDBFF]$/, '');
    if (!name || provided.includes('@') || (!ours && refusalFor(name, PERSON))) return null;
    return name;
}

module.exports = { automaticHandle, isAutomaticHandle, accountName };
