// services/ordinaryChatMessage.js
// =============================================================================
// What a person may send as an ordinary chat message.
//
// The app draws money, bill, ticket, Susu and system cards from a message's
// type and metadata. Those messages are records the server writes when the
// event really happens (peerTransferController, sharedBillService,
// ticketController, groupChatService). An ordinary send naming one of those
// types would draw the same card for an event that never happened, so direct
// and group sends accept only the types below. It is an allow list: a card
// type added later is refused here until someone decides otherwise.
//
// Client metadata is never stored on an ordinary message. No ordinary type
// uses it, and it is where a card's transfer, bill or ticket id lives.
//
// Server code that writes event cards does not go through this check.
// =============================================================================

const { mayCarry, REFUSED } = require('./ourMedia');

const ORDINARY_TYPES = new Set(['TEXT', 'LINK', 'IMAGE', 'VIDEO', 'AUDIO', 'DOCUMENT', 'STICKER']);
const MEDIA_FILE_TYPES = new Set(['IMAGE', 'VIDEO', 'AUDIO', 'DOCUMENT']);

const refuse = (code, message) => ({ ok: false, code, message });

/**
 * The stored form of a client's message type: no type means TEXT, and case is
 * ignored, as older clients rely on both. Null when a person may not send it.
 */
function ordinaryType(raw) {
    if (raw === undefined || raw === null || raw === '') return 'TEXT';
    if (typeof raw !== 'string') return null;
    const type = raw.trim().toUpperCase();
    return ORDINARY_TYPES.has(type) ? type : null;
}

// Paths are protocol identifiers, never filenames supplied to a loader.
// The original wave aliases remain readable for existing messages.
const personalStickers = new Set([
    ...['wave', 'laugh', 'cool', 'sad', 'thumbsup', 'fire'].map(id => `assets/stickers/static/${id}.png`),
    ...['confetti', 'clap', 'heart', 'money'].map(id => `assets/stickers/animated/${id}.json`),
    ...[['BoysClub', 30], ['ResistanceDog', 27]].flatMap(([pack, count]) =>
        Array.from({ length: count }, (_, i) => 'assets/stickers/packs/' + pack + '-' + String(i + 1).padStart(2, '0') + '.tgs')),
    'assets/stickers/wave.png', 'assets/stickers/wave.json',
]);
const knownSticker = path => personalStickers.has(path);

/**
 * Checks one ordinary send. Returns { ok: true, type } or
 * { ok: false, code, message }.
 */
function checkOrdinaryMessage({ type: rawType, content, mediaUrl, stickerAssetPath }) {
    const type = ordinaryType(rawType);
    if (!type) return refuse('MESSAGE_TYPE_NOT_ALLOWED', 'This type of message cannot be sent.');

    const wrongShape = [content, mediaUrl, stickerAssetPath]
        .some((v) => v !== undefined && v !== null && typeof v !== 'string');
    if (wrongShape) return refuse('INVALID_MESSAGE', 'Message content is not valid.');

    const hasText = Boolean(content && content.trim());
    if (MEDIA_FILE_TYPES.has(type) && !mediaUrl) {
        return refuse('INVALID_MESSAGE', 'mediaUrl required for media messages.');
    }
    if (stickerAssetPath && (type !== 'STICKER' || !knownSticker(stickerAssetPath) || mediaUrl)) {
        return refuse('INVALID_MESSAGE', 'Choose a sticker from the available packs.');
    }
    if (type === 'STICKER' && !stickerAssetPath) {
        return refuse('INVALID_MESSAGE', 'stickerAssetPath required for sticker messages.');
    }
    // Older clients attach a file without naming its type, so a TEXT message
    // may carry only a mediaUrl.
    if ((type === 'TEXT' || type === 'LINK') && !hasText && !mediaUrl) {
        return refuse('INVALID_MESSAGE', 'Message content is required.');
    }
    // The reader's phone loads this address by itself.
    if (!mayCarry({ type, content, mediaUrl })) return refuse(REFUSED.code, REFUSED.message);
    return { ok: true, type };
}

// Stickers belong to personal friend and group chats. Work, business, ticket
// and trade chats refuse them, and only DirectMessage and GroupMessage have
// columns for the picture.
const STICKER_REFUSAL = Object.freeze({
    code: 'STICKERS_NOT_ALLOWED',
    message: 'Stickers cannot be sent in this chat.',
});

const namesSticker = (value) => typeof value === 'string' && value.trim().toUpperCase() === 'STICKER';

/**
 * Whether a client's message is a sticker, or has one attached under another
 * type. Client metadata counts, as ticket messages store it.
 */
function carriesSticker(message) {
    if (!message || typeof message !== 'object') return false;
    const has = (m) => Boolean(m.stickerAssetPath)
        || [m.type, m.messageType, m.mediaType].some(namesSticker);
    const { metadata } = message;
    return has(message) || Boolean(metadata && typeof metadata === 'object' && has(metadata));
}

module.exports = { knownSticker, ordinaryType, checkOrdinaryMessage, carriesSticker, STICKER_REFUSAL };
