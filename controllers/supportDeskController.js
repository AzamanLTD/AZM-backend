// controllers/supportDeskController.js — the support desk in the admin portal
// (services/support/desk).
'use strict';

const { wrap, by } = require('../services/support/http');
const desk = require('../services/support/desk');
const people = require('../services/support/people');

exports.me = wrap(async (req, res, prisma) => {
    res.json({ success: true, ...await people.deskOf(prisma, req.user.id) });
});

exports.setOn = wrap(async (req, res, prisma) => {
    res.json({ success: true, ...await people.setOn(prisma, req.user.id, req.body?.on, by(req)) });
});

exports.people = wrap(async (req, res, prisma) => {
    res.json({ success: true, people: await people.listPeople(prisma) });
});

exports.list = wrap(async (req, res, prisma) => {
    const { view, cursor, q } = req.query;
    res.json({ success: true, ...await desk.listForDesk(prisma, req.user.id, { view, cursor, q }) });
});

exports.read = wrap(async (req, res, prisma) => {
    res.json({ success: true, ...await desk.readForDesk(prisma, req.user.id, req.params.id, { cursor: req.query.cursor }) });
});

exports.answer = wrap(async (req, res, prisma) => {
    const answer = await desk.answer(prisma, req.user.id, req.params.id, req.body, by(req));
    res.status(answer.created ? 201 : 200).json({ success: true, ...answer });
});

exports.note = wrap(async (req, res, prisma) => {
    const answer = await desk.addNote(prisma, req.user.id, req.params.id, req.body);
    res.status(answer.created ? 201 : 200).json({ success: true, ...answer });
});

exports.handOver = wrap(async (req, res, prisma) => {
    res.json({ success: true, ...await desk.handOver(prisma, req.params.id, req.body?.toUserId, by(req)) });
});

exports.changeStatus = wrap(async (req, res, prisma) => {
    res.json({ success: true, ...await desk.changeStatus(prisma, req.params.id, req.body?.status, by(req)) });
});
