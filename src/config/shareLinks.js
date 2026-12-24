'use strict';

// Where shared Azaman links live. Each page there shows what was shared and
// opens the app. azaman.tech answers directly; azaman.me sends people on to its
// www address, and Android does not accept a link that is sent on, so links are
// made here on azaman.tech. The app keeps opening older azaman.me links.
const SHARE_LINK_BASE = 'https://azaman.tech';

const shareLink = (path) => `${SHARE_LINK_BASE}${path}`;

module.exports = { SHARE_LINK_BASE, shareLink };
