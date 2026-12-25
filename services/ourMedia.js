// services/ourMedia.js
// =============================================================================
// Which picture and file addresses may be shown to other people.
//
// A phone that shows a message or a profile loads its pictures by itself. Only
// files uploaded to Azaman may be asked for that way, so the owner of another
// website learns nothing about who read what, or when.
// =============================================================================
'use strict';

const MAX_ADDRESS = 2048;

const REFUSED = Object.freeze({
    code: 'OUTSIDE_ADDRESS',
    message: 'Upload the file in Azaman. An address of another website cannot be used here.',
});

const parsed = (value) => {
    if (typeof value !== 'string' || !value || value.length > MAX_ADDRESS) return null;
    try {
        const url = new URL(value);
        return url.username || url.password ? null : url;
    } catch {
        return null;
    }
};

const ownBase = () => parsed(process.env.SERVER_BASE_URL || process.env.RENDER_EXTERNAL_URL || '');

/**
 * What an address in our own picture store names, or null when it is not one:
 * { resourceType, publicId, format }. A file the store fetched from another
 * website is not ours.
 */
function inOurStore(value) {
    const url = parsed(value);
    const cloud = process.env.CLOUDINARY_CLOUD_NAME;
    if (!url || !cloud || url.protocol !== 'https:' || url.port || url.hostname !== 'res.cloudinary.com') return null;
    let path;
    try { path = decodeURIComponent(url.pathname); } catch { return null; }
    const match = /^\/([^/]+)\/(image|video|raw)\/upload\/(.+)$/.exec(path);
    if (!match || match[1] !== cloud || match[3].split('/').some((part) => part === '..' || part === '.')) return null;
    // An address may name how to show the file before its version (w_300,c_fill/v12/…).
    const versioned = /^(?:.*\/)?v\d+\/(.+)$/.exec(match[3]);
    const name = versioned ? versioned[1] : match[3];
    // A raw file keeps its ending as part of its name.
    const ending = match[2] === 'raw' ? null : /^(.+)\.([a-z0-9]+)$/i.exec(name);
    return { resourceType: match[2], publicId: ending ? ending[1] : name, format: ending ? ending[2].toLowerCase() : null };
}

/** Was this file uploaded to Azaman? */
function isOurMedia(value) {
    if (inOurStore(value)) return true;
    // Older messages name a file on this server without the server's name.
    if (typeof value === 'string' && value.length <= MAX_ADDRESS && /^\/uploads\/[\w-]/.test(value) && !/\.\.|\\|%/.test(value)) return true;
    const url = parsed(value);
    if (!url || !/^\/uploads\/[^/]/.test(url.pathname)) return false;
    const own = ownBase();
    if (own && url.origin === own.origin) return true;
    // A developer's own machine.
    return process.env.NODE_ENV !== 'production' && url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname);
}

/**
 * May a message carry this address? A link message names the page it links to,
 * which its own words already show; nothing is loaded from it.
 */
const mayCarry = ({ type, content, mediaUrl }) => !mediaUrl || isOurMedia(mediaUrl)
    || (type === 'LINK' && /^https?:$/.test(parsed(mediaUrl)?.protocol || '')
        && (!content || String(content).includes(mediaUrl)));

module.exports = { isOurMedia, inOurStore, mayCarry, REFUSED };
