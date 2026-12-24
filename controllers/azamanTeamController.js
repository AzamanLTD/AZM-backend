// controllers/azamanTeamController.js — staff manage the Azaman team
// (services/azamanTeamService). The routes and their right are in
// routes/adminRoutes.js.
'use strict';

const logger = require('../src/config/logger');
const team = require('../services/azamanTeamService');

const wrap = (fn) => async (req, res) => {
    try {
        await fn(req, res, req.app.get('prisma'));
    } catch (err) {
        if (err instanceof team.AzamanTeamError) {
            return res.status(err.status).json({ success: false, code: err.code, message: err.message });
        }
        logger.error({ err }, '[azamanTeam] request failed');
        return res.status(500).json({ success: false, message: 'Something went wrong. Please try again.' });
    }
};

const who = (req) => ({ email: req.body?.email, azamanId: req.body?.azamanId });

exports.list = wrap(async (req, res, prisma) => {
    res.json({ success: true, ...await team.listTeam(prisma) });
});

exports.find = wrap(async (req, res, prisma) => {
    res.json({ success: true, ...await team.findPerson(prisma, who(req)) });
});

exports.give = wrap(async (req, res, prisma) => {
    const { member, given } = await team.giveTeamRole(prisma, {
        actor: req.user, ipAddress: req.ip, role: req.body?.role, ...who(req),
    });
    res.status(given ? 201 : 200).json({ success: true, member, given });
});

exports.remove = wrap(async (req, res, prisma) => {
    const removed = await team.removeTeamRole(prisma, {
        actor: req.user, ipAddress: req.ip, userId: req.params.userId, role: req.params.role,
    });
    res.json({ success: true, removed });
});
