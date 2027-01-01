// controllers/devicePairingController.js
// =============================================================================
// Phone pairing: /api/devices (services/devicePairingService.js).
//
// Portal routes run after requirePermission('devices.manage'), which resolved
// the caller's own business (req.businessProfileId), never one the client
// names. Phone routes act for req.user only. Refusals carry a code.
// =============================================================================
'use strict';

const pairing = require('../services/devicePairingService');
const logger = require('../src/config/logger');

const prismaOf = (req) => req.prisma || req.app.get('prisma');
const ioOf = (req) => (req.app && typeof req.app.get === 'function' ? (req.app.get('socketio') || req.app.get('io')) : undefined);

const handle = (where, fn) => async (req, res) => {
    try {
        await fn(req, res, prismaOf(req));
    } catch (err) {
        if (err && err.code && err.statusCode) {
            return res.status(err.statusCode).json({ success: false, code: err.code, message: err.message });
        }
        logger.error({ err }, `[devicePairing.${where}] failed`);
        return res.status(500).json({ success: false, message: 'Pairing could not be reached just now. Try again.' });
    }
};

// ── Portal ─────────────────────────────────────────────────────────────────
exports.start = handle('start', async (req, res, prisma) => {
    const out = await pairing.start(prisma, {
        businessProfileId: req.businessProfileId,
        userId: req.user.id,
        label: req.body?.label,
    });
    res.status(201).json({ success: true, ...out });
});

exports.list = handle('list', async (req, res, prisma) => {
    res.json({ success: true, pairings: await pairing.listForBusiness(prisma, { businessProfileId: req.businessProfileId }) });
});

exports.endByBusiness = handle('endByBusiness', async (req, res, prisma) => {
    const out = await pairing.endByBusiness(prisma, {
        businessProfileId: req.businessProfileId,
        id: req.params.id,
        userId: req.user.id,
        io: ioOf(req),
    });
    res.json({ success: true, pairing: out });
});

// ── Phone ──────────────────────────────────────────────────────────────────
exports.claim = handle('claim', async (req, res, prisma) => {
    const out = await pairing.claim(prisma, {
        userId: req.user.id,
        scanned: req.body?.code,
        deviceName: req.body?.deviceName,
        shiftHours: req.body?.shiftHours,
        io: ioOf(req),
    });
    res.json({ success: true, ...out });
});

exports.mine = handle('mine', async (req, res, prisma) => {
    res.json({ success: true, pairing: await pairing.mine(prisma, { userId: req.user.id }) });
});

exports.endMine = handle('endMine', async (req, res, prisma) => {
    const out = await pairing.endMine(prisma, { userId: req.user.id, id: req.params.id, io: ioOf(req) });
    res.json({ success: true, pairing: out });
});

exports.scan = handle('scan', async (req, res, prisma) => {
    const out = await pairing.relayScan(prisma, {
        userId: req.user.id,
        id: req.params.id,
        kind: req.body?.kind,
        value: req.body?.value,
        requireReceipt: req.body?.requireReceipt === true,
        io: ioOf(req),
    });
    res.json({ success: true, ...out });
});
