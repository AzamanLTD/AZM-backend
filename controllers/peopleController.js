// controllers/peopleController.js — find somebody, open everything under them,
// write to them and sign them out (services/people). The admin routes give the
// full view; the support desk's own routes always give the reduced one.
'use strict';

const { wrap, by } = require('../services/support/http');
const { SupportError } = require('../services/support/rules');
const { findPeople } = require('../services/people/find');
const { everythingOf } = require('../services/people/person');
const { signOutEverywhere } = require('../services/people/signOut');
const desk = require('../services/support/desk');

const read = (view) => wrap(async (req, res, prisma) => {
    res.set('Cache-Control', 'private, no-store');
    res.json({ success: true, ...await everythingOf(prisma, req.params.id, { view, actor: req.user, ipAddress: req.ip }) });
});
const find = (contacts) => wrap(async (req, res, prisma) => {
    res.set('Cache-Control', 'private, no-store');
    res.json({ success: true, ...await findPeople(prisma, req.query.q, { contacts }) });
});

exports.find = find(true);
exports.findForDesk = find(false);
exports.read = read('FULL');
exports.readForDesk = read('SUPPORT');

exports.write = wrap(async (req, res, prisma) => {
    const answer = await desk.writeFirst(prisma, req.user.id, req.params.id, req.body, by(req));
    res.status(answer.created ? 201 : 200).json({ success: true, ...answer });
});

exports.signOut = wrap(async (req, res, prisma) => {
    res.json({ success: true, ...await signOutEverywhere(prisma, req.params.id, by(req)) });
});

/** From the desk only for somebody one is helping right now. */
exports.signOutFromDesk = wrap(async (req, res, prisma) => {
    const helping = await prisma.supportConversation.findFirst({
        where: { userId: Number(req.params.id) || 0, assignedToId: req.user.id, status: { not: 'SOLVED' } }, select: { id: true },
    });
    if (!helping) throw new SupportError(403, 'NOT_HELPING', 'You can do this for somebody whose conversation you have.');
    res.json({ success: true, ...await signOutEverywhere(prisma, req.params.id, { ...by(req), conversationId: helping.id }) });
});
