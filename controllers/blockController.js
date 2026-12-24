// controllers/blockController.js — the caller's own blocks (services/userBlockService).
'use strict';

const logger = require('../src/config/logger');
const userBlocks = require('../services/userBlockService');

const wrap = (fn) => async (req, res) => {
    try {
        await fn(req, res, req.app.get('prisma'));
    } catch (err) {
        if (err instanceof userBlocks.UserBlockError) {
            return res.status(err.status).json({ success: false, code: err.code, message: err.message });
        }
        logger.error({ err }, '[blocks] request failed');
        return res.status(500).json({ success: false, message: 'Something went wrong. Please try again.' });
    }
};

/** A user id sent as a number or as digits; anything else is refused by the service. */
const personId = (value) => (/^\d{1,10}$/.test(String(value ?? '')) ? Number(value) : NaN);

exports.list = wrap(async (req, res, prisma) => {
    res.json({ success: true, blocks: await userBlocks.listBlocks(prisma, req.user.id) });
});

exports.block = wrap(async (req, res, prisma) => {
    await userBlocks.blockUser(prisma, req.user.id, personId(req.body?.userId));
    res.json({ success: true, blocked: true });
});

exports.unblock = wrap(async (req, res, prisma) => {
    await userBlocks.unblockUser(prisma, req.user.id, personId(req.params.userId));
    res.json({ success: true, blocked: false });
});
