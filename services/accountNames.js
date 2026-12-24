const { randomBytes } = require('node:crypto');

// Handles remain searchable identifiers, independent of the editable name.
// Never copy email addresses or Apple relay identifiers into them.
function automaticHandle() {
    return 'member_' + randomBytes(6).toString('hex');
}

// The member has not picked a username yet.
const isAutomaticHandle = (handle) => /^member_[0-9a-f]{12}$/.test(handle);

function accountName(providerName, email) {
    const name = typeof providerName === 'string' ? providerName.trim().replace(/\s+/g, ' ') : '';
    if (name && !name.includes('@')) return name.slice(0, 50).replace(/[\uD800-\uDBFF]$/, '');
    const [local, domain] = email.toLowerCase().split('@');
    if (domain === 'privaterelay.appleid.com') return null;
    const words = local.split('+')[0].replace(/\d+$/, '').split(/[._-]+/);
    if (!words.every(word => /^[a-z]{2,16}$/.test(word)) || words.length > 3) return null;
    return words.map(word => word[0].toUpperCase() + word.slice(1)).join(' ');
}

module.exports = { automaticHandle, isAutomaticHandle, accountName };
