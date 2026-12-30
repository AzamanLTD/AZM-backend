// services/messagePreview.js
// =============================================================================
// The card shown under a link in a message.
//
// The server makes it from the page itself (services/linkPreviewService), never
// from what the sender's phone says the page is. Its picture is fetched through
// our own picture store, so opening a chat tells the other website nothing.
//
// A link to Azaman's own pages is the one exception: the app knows the shop or
// product better than the page's own words do, so its text is kept.
// =============================================================================
'use strict';

const logger = require('../src/config/logger');
const LinkPreviewService = require('./linkPreviewService');
const { throughOurStore } = require('./cloudinaryService');
const { isOurMedia } = require('./ourMedia');
const { SHARE_LINK_BASE } = require('../src/config/shareLinks');

const OUR_PAGES = new Set([new URL(SHARE_LINK_BASE).hostname, 'www.azaman.tech', 'azaman.me', 'www.azaman.me']);
const LINK = /https?:\/\/[^\s<>"']+/i;

const words = (value, max) => (typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : null);
const picture = (address) => (!address ? null : isOurMedia(address) ? address : throughOurStore(address));

const isOurPage = (link) => {
    try {
        const url = new URL(link);
        return url.protocol === 'https:' && !url.port && !url.username && OUR_PAGES.has(url.hostname);
    } catch {
        return false;
    }
};

const linkIn = ({ type, content, mediaUrl }) => {
    const said = typeof content === 'string' ? LINK.exec(content)?.[0].replace(/[.,;:!?)\]]+$/, '') : null;
    return said || (type === 'LINK' && typeof mediaUrl === 'string' ? mediaUrl : null);
};

/**
 * The card to store with a message, or null for none. `linkPreview` is what the
 * sender's phone sent: it says that a card is wanted, and is otherwise used only
 * for a link to our own pages.
 */
async function previewFor(prisma, { type, content, mediaUrl, linkPreview }, service = null) {
    const sent = linkPreview && typeof linkPreview === 'object' && !Array.isArray(linkPreview) ? linkPreview : null;
    if (!sent && type !== 'LINK') return null;
    const link = linkIn({ type, content, mediaUrl });
    if (!link) return null;

    if (sent && isOurPage(link)) {
        return {
            url: link, title: words(sent.title, 200), description: words(sent.description, 500),
            image: isOurMedia(sent.image) ? sent.image : null, favicon: null,
            siteName: words(sent.siteName, 60), status: 'OK',
        };
    }
    try {
        const made = await (service || new LinkPreviewService(prisma)).fetch(link);
        return made && { ...made, image: picture(made.image), favicon: picture(made.favicon) };
    } catch (err) {
        logger.warn({ message: err.message }, '[messagePreview] a link card could not be made');
        return null; // the message shows the plain link
    }
}

module.exports = { linkIn, previewFor };
