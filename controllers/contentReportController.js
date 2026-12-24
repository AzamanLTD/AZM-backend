// controllers/contentReportController.js — reports of people and content
// (services/contentReportService). The staff routes are in routes/adminRoutes.js.
'use strict';

const logger = require('../src/config/logger');
const { audit } = require('../utils/audit');
const reports = require('../services/contentReportService');

const wrap = (fn) => async (req, res) => {
    try {
        await fn(req, res, req.app.get('prisma'));
    } catch (err) {
        if (err instanceof reports.ContentReportError) {
            return res.status(err.status).json({ success: false, code: err.code, message: err.message });
        }
        logger.error({ err }, '[contentReports] request failed');
        return res.status(500).json({ success: false, message: 'Something went wrong. Please try again.' });
    }
};

exports.create = wrap(async (req, res, prisma) => {
    const { report, created } = await reports.createReport(prisma, req.user.id, req.body);
    res.status(created ? 201 : 200).json({ success: true, report });
});

exports.list = wrap(async (req, res, prisma) => {
    const { status, cursor } = req.query;
    const page = await reports.listReports(prisma, { status, cursor });
    // A report can hold a private message, so reading them is recorded too.
    await audit(prisma, {
        actorId: req.user.id, actorName: req.user.username, action: 'VIEW_CONTENT_REPORTS',
        targetType: 'CONTENT_REPORT', ipAddress: req.ip,
        metadata: { status: status ?? null, reportIds: page.reports.map((r) => r.id) },
    });
    res.json({ success: true, ...page });
});

exports.review = wrap(async (req, res, prisma) => {
    const { status, note } = req.body || {};
    const report = await reports.reviewReport(prisma, {
        reportId: req.params.id, actor: req.user, ipAddress: req.ip, status, note,
    });
    res.json({ success: true, report });
});
