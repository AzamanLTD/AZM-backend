// services/businessOS/vehiclePapers.js
// =============================================================================
// A vehicle's papers: insurance, roadworthy, permit, driver's licence, other.
// Each has an end date and may have one photo. The photo is sealed in the
// database (services/externalPaymentStore), never at a public address, and
// only a person who manages the vehicles can open it.
//
// The business hears 30, 7 and 1 day before the end, once each.
// =============================================================================
'use strict';

const logger = require('../../src/config/logger');
const { seal, read } = require('../externalPaymentStore');
const { refusal, vehicleName } = require('./rideTrips');

const KINDS = Object.freeze({
    INSURANCE: 'Insurance', ROADWORTHY: 'Roadworthy', PERMIT: 'Permit', DRIVER_LICENCE: 'Driver\'s licence', OTHER: 'Other paper',
});
const REMIND_DAYS = Object.freeze([1, 7, 30]);
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_PAPERS = 20;

const PAPER_SELECT = Object.freeze({
    id: true, kind: true, label: true, endsOn: true, photoAt: true, lastReminder: true,
});

// Ghana keeps UTC all year, so its day is the UTC day.
const dayOf = (when) => new Date(new Date(when).toISOString().slice(0, 10));
const daysLeft = (endsOn, now) => Math.round((dayOf(endsOn) - dayOf(now)) / DAY_MS);

const paperView = (row, now = new Date()) => {
    const left = daysLeft(row.endsOn, now);
    return {
        id: row.id,
        kind: row.kind,
        // What to call it: "Insurance", "Driver's licence (Kofi)", "Fire certificate".
        name: row.kind === 'OTHER' && row.label ? row.label : `${KINDS[row.kind]}${row.label ? ` (${row.label})` : ''}`,
        label: row.label,
        endsOn: new Date(row.endsOn).toISOString().slice(0, 10),
        daysLeft: left,
        // OK, SOON (30 days or fewer) or ENDED. A paper is good on its last day.
        state: left < 0 ? 'ENDED' : left <= 30 ? 'SOON' : 'OK',
        hasPhoto: Boolean(row.photoAt),
        photoAt: row.photoAt || null,
    };
};

function endDate(value) {
    const day = typeof value === 'string' && /^2\d{3}-\d{2}-\d{2}$/.test(value) ? new Date(`${value}T00:00:00.000Z`) : null;
    if (!day || Number.isNaN(day.getTime()) || day.toISOString().slice(0, 10) !== value || value > '2100-01-01') {
        throw refusal(400, 'END_DATE_INVALID', 'Choose the day the paper ends.');
    }
    return day;
}

function labelOf(value) {
    if (value === null || value === undefined || value === '') return null;
    if (typeof value !== 'string' || value.trim().length > 80) throw refusal(400, 'LABEL_INVALID', 'The name can have at most 80 letters.');
    return value.trim() || null;
}

const needsName = (kind, label) => {
    if (kind === 'OTHER' && !label) throw refusal(400, 'LABEL_REQUIRED', 'Say what paper it is.');
};

// The reminder whose day has already gone by when the date is typed: the
// person typing it can see that.
const alreadyPast = (endsOn, now) => REMIND_DAYS.find((d) => daysLeft(endsOn, now) < d) ?? null;

const paperOf = (input) => ({ id: String(input.paperId), vehicleId: String(input.vehicleId), businessProfileId: input.businessProfileId });
const noPaper = () => refusal(404, 'PAPER_NOT_FOUND', 'This paper is not there any more.');

async function addPaper(db, { businessProfileId, vehicleId, body = {}, now = new Date() }) {
    const vehicle = await db.transitVehicle.findFirst({ where: { id: String(vehicleId), businessProfileId }, select: { id: true } });
    if (!vehicle) throw refusal(404, 'VEHICLE_NOT_FOUND', 'Vehicle not found.');
    const kind = String(body.kind || '').toUpperCase();
    if (!Object.hasOwn(KINDS, kind)) throw refusal(400, 'PAPER_KIND_INVALID', 'Choose what paper it is.');
    const label = labelOf(body.label);
    needsName(kind, label);
    const endsOn = endDate(body.endsOn);
    if (await db.vehiclePaper.count({ where: { vehicleId: vehicle.id } }) >= MAX_PAPERS) {
        throw refusal(409, 'TOO_MANY_PAPERS', `A vehicle can have at most ${MAX_PAPERS} papers. Remove an old one first.`);
    }
    const row = await db.vehiclePaper.create({
        data: { businessProfileId, vehicleId: vehicle.id, kind, label, endsOn, lastReminder: alreadyPast(endsOn, now) }, select: PAPER_SELECT,
    });
    return paperView(row, now);
}

/** A new end date (the paper was renewed) starts its reminders again. */
async function changePaper(db, { body = {}, now = new Date(), ...input }) {
    const where = paperOf(input);
    const row = await db.vehiclePaper.findFirst({ where, select: PAPER_SELECT });
    if (!row) throw noPaper();
    const data = {};
    if (body.label !== undefined) { data.label = labelOf(body.label); needsName(row.kind, data.label); }
    if (body.endsOn !== undefined) {
        const endsOn = endDate(body.endsOn);
        if (endsOn.getTime() !== new Date(row.endsOn).getTime()) Object.assign(data, { endsOn, lastReminder: alreadyPast(endsOn, now) });
    }
    if (!Object.keys(data).length) return paperView(row, now);
    const { count } = await db.vehiclePaper.updateMany({ where, data });
    if (!count) throw noPaper();
    return paperView({ ...row, ...data }, now);
}

async function removePaper(db, input) {
    const { count } = await db.vehiclePaper.deleteMany({ where: paperOf(input) });
    if (!count) throw noPaper();
}

async function savePhoto(db, { file, userId, now = new Date(), ...input }) {
    const sealedImage = seal({ mime: file.mimetype, image: file.buffer.toString('base64') });
    const { count } = await db.vehiclePaper.updateMany({ where: paperOf(input), data: { sealedImage, photoBy: userId, photoAt: now } });
    if (!count) throw noPaper();
    return { paperId: String(input.paperId), hasPhoto: true };
}

async function openPhoto(db, input) {
    const row = await db.vehiclePaper.findFirst({ where: paperOf(input), select: { sealedImage: true } });
    if (!row) throw noPaper();
    if (!row.sealedImage) throw refusal(404, 'NO_PHOTO', 'There is no photo of this paper yet.');
    const { mime, image } = read(row.sealedImage);
    return { paperId: String(input.paperId), mime, image };
}

/**
 * Tell each business about papers that end soon. `lastReminder` is claimed
 * before anybody is told, so two servers at once send one notice, and a day
 * the server was down is caught up on the next.
 */
async function remindPapers(app, { now = new Date() } = {}) {
    const { tellBusiness } = require('../tellBusiness');
    const db = app.get('prisma');
    const today = dayOf(now);
    const papers = await db.vehiclePaper.findMany({
        where: { endsOn: { gte: today, lte: new Date(today.getTime() + 30 * DAY_MS) } },
        select: { ...PAPER_SELECT, businessProfileId: true, vehicleId: true, vehicle: { select: { make: true, model: true, licensePlate: true } } },
        orderBy: { endsOn: 'asc' },
    });
    let told = 0;
    for (const paper of papers) {
        const left = daysLeft(paper.endsOn, now);
        const step = REMIND_DAYS.find((d) => left <= d);
        if (paper.lastReminder !== null && paper.lastReminder <= step) continue;
        try {
            // The new one is already here, added beside the old one.
            const renewed = await db.vehiclePaper.findFirst({
                where: { vehicleId: paper.vehicleId, kind: paper.kind, label: paper.label, endsOn: { gt: paper.endsOn } }, select: { id: true },
            });
            if (renewed) continue;
            const claim = await db.vehiclePaper.updateMany({
                where: { id: paper.id, endsOn: paper.endsOn, lastReminder: paper.lastReminder }, data: { lastReminder: step },
            });
            if (claim.count !== 1) continue;
            const view = paperView(paper, now);
            const when = left === 0 ? 'today' : left === 1 ? 'tomorrow' : `in ${left} days`;
            await tellBusiness(app, {
                businessProfileId: paper.businessProfileId,
                rights: ['transit.fleet.manage'],
                title: `${view.name} ends ${when}`,
                body: `${vehicleName(paper.vehicle)}: the paper ends on ${view.endsOn.split('-').reverse().join('/')}. Renew it and save the new date.`,
                opens: 'VEHICLE',
                ids: { vehicleId: paper.vehicleId, paperId: paper.id },
            });
            told += 1;
        } catch (err) {
            logger.error({ err: { message: err.message }, paperId: paper.id }, '[vehicle-papers] reminder failed');
        }
    }
    return { due: papers.length, told };
}

module.exports = { KINDS, PAPER_SELECT, paperView, addPaper, changePaper, removePaper, savePhoto, openPhoto, remindPapers };
