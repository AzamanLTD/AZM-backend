// services/support/http.js — turns the desk's refusals into answers.
'use strict';

const logger = require('../../src/config/logger');
const { SupportError } = require('./rules');
const { AzamanTeamError } = require('../azamanTeamService');

/** `fn(req, res, prisma)`. A refused lookup of a person comes from the badge service. */
const wrap = (fn) => async (req, res) => {
    try {
        await fn(req, res, req.app.get('prisma'));
    } catch (err) {
        if (err instanceof SupportError || err instanceof AzamanTeamError) {
            return res.status(err.status).json({ success: false, code: err.code, message: err.message });
        }
        logger.error({ err }, '[support] request failed');
        return res.status(500).json({ success: false, message: 'Something went wrong. Please try again.' });
    }
};

/** Who is acting, for the record, and how to send notices. */
const by = (req) => ({ actor: req.user, ipAddress: req.ip, notificationService: req.app.get('notificationService') });

module.exports = { wrap, by };
