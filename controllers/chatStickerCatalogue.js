'use strict';

const { createHash } = require('node:crypto');

// Metadata only. The mobile app already ships the files. No database or
// storage service is needed at request time, even after an offline launch.
const body = Buffer.from(JSON.stringify(require('../assets/chat-stickers.json')));
const tag = 'W/"' + createHash('sha256').update(body).digest('hex') + '"';

module.exports = function stickerCatalogue(_req, res) {
    // Express handles conditional GET and HEAD after authentication.
    res.vary('Authorization').set({
        'Cache-Control': 'private, no-cache, must-revalidate',
        'ETag': tag,
        'Content-Type': 'application/json; charset=utf-8',
    }).send(body);
};
