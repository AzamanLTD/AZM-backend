// controllers/supportController.js — writing to Azaman from the app
// (services/support/conversations).
'use strict';

const { wrap, by } = require('../services/support/http');
const mine = require('../services/support/conversations');

exports.list = wrap(async (req, res, prisma) => {
    res.json({ success: true, ...await mine.listMine(prisma, req.user.id, { cursor: req.query.cursor }) });
});

exports.open = wrap(async (req, res, prisma) => {
    const answer = await mine.openConversation(prisma, req.user.id, req.body, by(req));
    res.status(answer.created ? 201 : 200).json({ success: true, ...answer });
});

exports.read = wrap(async (req, res, prisma) => {
    res.json({ success: true, ...await mine.readMine(prisma, req.user.id, req.params.id, { cursor: req.query.cursor }) });
});

exports.write = wrap(async (req, res, prisma) => {
    const answer = await mine.writeMessage(prisma, req.user.id, req.params.id, req.body, by(req));
    res.status(answer.created ? 201 : 200).json({ success: true, ...answer });
});
