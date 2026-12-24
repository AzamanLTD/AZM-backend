// controllers/devBadgeController.js — the staff side of the Dev badge
// (services/devBadgeService). The routes and their right are in
// routes/adminRoutes.js.
'use strict';

const logger = require('../src/config/logger');
const devBadges = require('../services/devBadgeService');

const wrap = (fn) => async (req, res) => {
    try {
        await fn(req, res, req.app.get('prisma'));
    } catch (err) {
        if (err instanceof devBadges.DevBadgeError) {
            return res.status(err.status).json({ success: false, code: err.code, message: err.message });
        }
        logger.error({ err }, '[devBadges] request failed');
        return res.status(500).json({ success: false, message: 'Something went wrong. Please try again.' });
    }
};

const who = (req) => ({ email: req.body?.email, azamanId: req.body?.azamanId });

exports.list = wrap(async (req, res, prisma) => {
    res.json({ success: true, ...await devBadges.listDevBadges(prisma) });
});

exports.find = wrap(async (req, res, prisma) => {
    res.json({ success: true, ...await devBadges.findPerson(prisma, who(req)) });
});

exports.give = wrap(async (req, res, prisma) => {
    const { dev, given } = await devBadges.giveDevBadge(prisma, { actor: req.user, ipAddress: req.ip, ...who(req) });
    res.status(given ? 201 : 200).json({ success: true, dev, given });
});

exports.remove = wrap(async (req, res, prisma) => {
    const removed = await devBadges.removeDevBadge(prisma, { actor: req.user, ipAddress: req.ip, userId: req.params.userId });
    res.json({ success: true, removed });
});
