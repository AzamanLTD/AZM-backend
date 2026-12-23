// middleware/refuseStickers.js
// For the send routes of work, business, ticket and trade chats: a request
// that carries a sticker is refused (services/ordinaryChatMessage.js) instead
// of its text being sent without the picture.
'use strict';

const { carriesSticker, STICKER_REFUSAL } = require('../services/ordinaryChatMessage');

module.exports = function refuseStickers(req, res, next) {
    if (carriesSticker(req.body)) return res.status(400).json({ success: false, ...STICKER_REFUSAL });
    return next();
};
