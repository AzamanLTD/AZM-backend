// controllers/privacyController.js — the caller's own privacy choices (services/privacyChoices).
'use strict';

const logger = require('../src/config/logger');
const privacy = require('../services/privacyChoices');

const answer = (what) => async (req, res) => {
    try {
        const data = await what(req.app.get('prisma'), req);
        res.set('Cache-Control', 'private, no-store');
        return res.json({ success: true, data, options: privacy.OPTIONS });
    } catch (err) {
        if (err instanceof privacy.PrivacyError) return privacy.refuse(res, err);
        logger.error({ err }, '[privacy] request failed');
        return res.status(500).json({ success: false, message: 'Your privacy choices could not be read or saved.' });
    }
};

exports.get = answer((prisma, req) => privacy.choicesOf(prisma, req.user.id));
exports.put = answer((prisma, req) => privacy.saveChoices(prisma, req.user.id, req.body));
