// controllers/supportPeopleController.js — admins choose the support people and
// their shifts (services/support/people). The routes and their right are in
// routes/adminRoutes.js.
'use strict';

const { wrap, by } = require('../services/support/http');
const people = require('../services/support/people');

const who = (req) => ({ email: req.body?.email, azamanId: req.body?.azamanId });

exports.list = wrap(async (req, res, prisma) => {
    res.json({ success: true, people: await people.listPeople(prisma) });
});

exports.find = wrap(async (req, res, prisma) => {
    res.json({ success: true, ...await people.findPerson(prisma, who(req)) });
});

exports.give = wrap(async (req, res, prisma) => {
    const answer = await people.giveRight(prisma, who(req), by(req));
    res.status(answer.given ? 201 : 200).json({ success: true, ...answer });
});

exports.remove = wrap(async (req, res, prisma) => {
    res.json({ success: true, removed: await people.removeRight(prisma, req.params.userId, by(req)) });
});

exports.addShift = wrap(async (req, res, prisma) => {
    const answer = await people.addShift(prisma, req.params.userId, req.body, by(req));
    res.status(answer.added ? 201 : 200).json({ success: true, ...answer });
});

exports.removeShift = wrap(async (req, res, prisma) => {
    res.json({ success: true, ...await people.removeShift(prisma, req.params.userId, req.params.shiftId, by(req)) });
});
