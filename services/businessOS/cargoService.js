// services/businessOS/cargoService.js
// =============================================================================
// A parcel on a coach, from the counter to the hand of the receiver.
//
//   PENDING → LOADED → IN_TRANSIT → DELIVERED      (at the station, on the
//   coach, on the way, handed over)
//   RETURNED and LOST at any step before that, always with a reason; a lost
//   parcel that turns up is returned or handed over.
//
// Steps go in that order and each writes one row that is never changed
// (CargoParcelEvent). A step sent twice, as an offline phone does, is
// recorded once. When the crew tap "left", every loaded parcel is on the way;
// when they tap "arrived", that is a row too.
//
// The receiver says a code of six digits at handover. It is sealed; the desk
// sees it once, when it is made. Sender and receiver are matched to an account
// by a phone number that person has proved is theirs. The business is never
// told whether there is one, and they never see each other's number.
// =============================================================================
'use strict';

const { randomInt } = require('node:crypto');
const { Prisma } = require('@prisma/client');
const { hashPhone } = require('../identity/phoneHash');
const { seal, read } = require('../externalPaymentStore');
const { parseCediAmount, isSent } = require('../cediAmount');
const { tellPerson } = require('../tellBusiness');
const { NOT_LEFT, TRIP_OVER, refusal, saidTime } = require('./rideTrips');
const { holdDeskAccess } = require('./cargoAccess');
const { OPEN_STATUSES } = require('../transitSearchService');

const NEXT = Object.freeze({
    PENDING: ['LOADED', 'RETURNED', 'LOST'],
    LOADED: ['IN_TRANSIT', 'PENDING', 'RETURNED', 'LOST'],
    IN_TRANSIT: ['DELIVERED', 'RETURNED', 'LOST'],
    LOST: ['RETURNED', 'DELIVERED'],
    DELIVERED: [],
    RETURNED: [],
});
const CLOSED = ['DELIVERED', 'RETURNED'];
// Pricing is a desk decision. It never advances the parcel or becomes the
// last custody step for a retry, a customer or the receiving station.
const custodyEvents = { step: { notIn: ['PRICE_RECORDED', 'PRICE_CHANGED'] } };
// The service writes these exact notes on delivery. Customer history can
// describe the method without publishing an operator note or the proof URL.
const HANDOVER_NOTES = Object.freeze({
    CODE: 'The receiver gave the code',
    WITHOUT_CODE: 'Handed over without the code',
    PROOF_LINK: 'Handed over with a photo',
});
const hasLeft = (trip) => trip.status === 'DEPARTED' || TRIP_OVER.includes(trip.status);
const SAID = { PENDING: 'at the station', LOADED: 'on the coach', IN_TRANSIT: 'on the way', DELIVERED: 'handed over', RETURNED: 'returned', LOST: 'marked as lost' };
const MAX_TRIES = 5;
const MAX_MOVE = 200;
// No 0, O, 1, I or L: the number is read aloud and typed by hand.
const LETTERS = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
const newWaybill = () => `W-${Array.from({ length: 6 }, () => LETTERS[randomInt(LETTERS.length)]).join('')}`;
const newCode = () => String(randomInt(1000000)).padStart(6, '0');

const TRIP = { select: { id: true, origin: true, destination: true, departureAt: true, arrivalAt: true, routeName: true, status: true } };
const cedis = (value) => (value === null || value === undefined ? null : new Prisma.Decimal(value).toFixed(2));
const reads = (parcel) => (parcel.handoverSealed ? read(parcel.handoverSealed).code : null);

/** A parcel as the business sees it. Never the code, nor whose account it matched. */
const parcelView = (row) => {
    const { handoverSealed, handoverTries, senderUserId, receiverUserId, events, transitTrip, ...parcel } = row;
    void senderUserId; void receiverUserId; void events;
    const tripStatus = transitTrip ? transitTrip.status : null;
    return {
        ...parcel,
        priceGhs: cedis(row.priceGhs),
        nextSteps: NEXT[row.status],
        hasCode: Boolean(handoverSealed),
        codeBlocked: Boolean(handoverSealed) && handoverTries >= MAX_TRIES,
        // Its trip was cancelled, or left without it: move it to another one.
        needsTrip: ['PENDING', 'LOADED'].includes(row.status)
            && (tripStatus === 'CANCELLED' || (row.status === 'PENDING' && ['DEPARTED', 'ARRIVED', 'COMPLETED'].includes(tripStatus))),
        ...(transitTrip ? { transitTrip } : {}),
    };
};

const eventView = (e) => ({ step: e.step, status: e.status, tripId: e.tripId, note: e.note, by: e.actor, at: e.at });
const by = (actor) => ({ actorId: actor ? actor.id : null, actor: actor && actor.username ? String(actor.username).slice(0, 120) : null });
const note = (db, parcel, { step, status = parcel.status, tripId = parcel.transitTripId, text = null, actor = null, at = new Date() }) => db.cargoParcelEvent.create({
    data: { parcelId: parcel.id, step, status, tripId, note: text, at, ...by(actor) },
});

const missing = () => refusal(404, 'PARCEL_NOT_FOUND', 'Parcel not found');
async function held(tx, { businessProfileId, parcelId }) {
    await tx.$queryRawUnsafe('SELECT "id" FROM "CargoParcel" WHERE "id" = $1 AND "businessProfileId" = $2 FOR UPDATE', String(parcelId), businessProfileId);
    const parcel = await tx.cargoParcel.findFirst({ where: { id: String(parcelId), businessProfileId } });
    if (!parcel) throw missing();
    return parcel;
}

const changedParcel = () => refusal(409, 'PARCEL_CHANGED', 'The waybill has changed. Open the parcel again before continuing.');

async function heldForDesk(tx, input) {
    const parcel = await held(tx, input);
    await holdDeskAccess(tx, input);
    return parcel;
}

// Older clients send neither field. A reviewed waybill must supply both.
// A repeated, already committed result may have advanced updatedAt, but
// must still match the reviewed trip, operator and delivery evidence.
function checkReview(parcel, { expectedTripId, expectedUpdatedAt }, replay = false) {
    if (expectedTripId === undefined && expectedUpdatedAt === undefined) return;
    const date = new Date(typeof expectedUpdatedAt === 'string' ? expectedUpdatedAt : NaN);
    if (typeof expectedTripId !== 'string' || !expectedTripId.trim() ||
        !Number.isFinite(+date) || date.toISOString() !== expectedUpdatedAt) {
        throw refusal(400, 'PARCEL_VERSION_INVALID', 'Open the parcel to check its trip and last change.');
    }
    if (expectedTripId !== parcel.transitTripId || (!replay && +date !== +parcel.updatedAt)) throw changedParcel();
}

async function deliveryReplay(tx, parcel, actor, method) {
    if (!parcel.deliveredAt) throw changedParcel();
    const events = await tx.cargoParcelEvent.findMany({
        where: { parcelId: parcel.id, step: 'DELIVERED', status: 'DELIVERED', tripId: parcel.transitTripId, at: parcel.deliveredAt },
        take: 2,
    });
    if (events.length !== 1 || events[0].actorId !== actor.id || events[0].note !== HANDOVER_NOTES[method]) throw changedParcel();
    return { parcel, changed: false };
}

// Only a complete phone number can grant access to a waybill. In particular,
// do not let general contact discovery strip letters out of a desk note.
const contactHash = phone => phone && /^\+?[0-9 ().-]{9,30}$/.test(phone) ? hashPhone(phone) : null;

async function holdContacts(tx, senderPhone, receiverPhone) {
    const sender = contactHash(senderPhone);
    const receiver = contactHash(receiverPhone);
    // Follow the request flow's user-before-trip lock order. A concurrent
    // change of verified number cannot strand a code on the former account.
    const people = await tx.$queryRaw`
        SELECT id, "phoneHash" FROM "User"
        WHERE "phoneHash" IN (${sender}, ${receiver}) AND "phoneVerified" AND NOT "isDeleted"
        ORDER BY id FOR SHARE`;
    const account = hash => {
        const matches = people.filter(p => p.phoneHash === hash);
        return matches.length === 1 ? matches[0].id : null;
    };
    return { senderUserId: account(sender), receiverUserId: account(receiver) };
}

const text = (value, what, limit, required) => {
    const clean = typeof value === 'string' || typeof value === 'number' ? String(value).trim() : '';
    if (required && !clean) throw refusal(400, 'PARCEL_FIELD_REQUIRED', `Type ${what}.`);
    if (clean.length > limit) throw refusal(400, 'PARCEL_FIELD_INVALID', `${what[0].toUpperCase()}${what.slice(1)} is too long.`);
    return clean || null;
};
const cediPrice = (value) => {
    try { return parseCediAmount(value, 'The parcel price', { allowZero: true }); } catch (err) { throw refusal(400, err.code, err.message); }
};

/** Takes a parcel in. Returns { parcel, handoverCode }: the code is shown this once. */
async function addParcel(prisma, input) {
    const { businessProfileId, body, actor } = input;
    // Cedi first: priceUsdc is the figure of older pages, stored only when it
    // is sent and never converted.
    const priceGhs = isSent(body.priceGhs) ? cediPrice(body.priceGhs) : null;
    const priceUsdc = isSent(body.priceUsdc) ? parseFloat(body.priceUsdc) : null;
    if (priceUsdc !== null && !Number.isFinite(priceUsdc)) throw refusal(400, 'PRICE_INVALID', 'priceUsdc must be a number');
    if (priceGhs === null && priceUsdc === null) throw refusal(400, 'CEDI_AMOUNT_INVALID', 'The parcel price is required, in cedis.');
    const weightKg = Number(body.weightKg);
    if (!Number.isFinite(weightKg) || weightKg <= 0 || weightKg > 5000) throw refusal(400, 'WEIGHT_INVALID', 'Type the weight in kilos.');
    const senderPhone = text(body.senderPhone, 'the sender\'s phone', 30, false);
    const receiverPhone = text(body.receiverPhone, 'the receiver\'s phone', 30, true);
    const code = newCode();
    const intake = {
        transitTripId: String(body.transitTripId || ''), businessProfileId,
        senderName: text(body.senderName, 'the sender\'s name', 120, true), senderPhone,
        receiverName: text(body.receiverName, 'the receiver\'s name', 120, true), receiverPhone,
        receiverAddress: text(body.receiverAddress, 'the address', 300, false),
        description: text(body.description, 'what it is', 300, true),
        notes: text(body.notes, 'the note', 1000, false),
        weightKg, priceUsdc, priceGhs,
        fragile: body.fragile === true || body.fragile === 'true',
        handoverSealed: seal({ code }),
    };
    for (let tries = 0; ; tries += 1) {
        try {
            const parcel = await prisma.$transaction(async (tx) => {
                const contacts = await holdContacts(tx, senderPhone, receiverPhone);
                const data = { ...intake, ...contacts };
                // Serialize every intake with departure, including counter
                // walk-ins which have no request to claim. The desk may
                // have lost its permission while waiting for the trip.
                const [trip] = await tx.$queryRaw`
                    SELECT "status"::text FROM "TransitTrip"
                    WHERE id = ${data.transitTripId} AND "businessProfileId" = ${businessProfileId} FOR UPDATE`;
                if (!trip) throw refusal(404, 'TRIP_NOT_FOUND', 'Trip not found');
                if (!OPEN_STATUSES.includes(trip.status)) throw refusal(409, 'TRIP_CLOSED', 'This trip is no longer open. Choose another one.');
                await holdDeskAccess(tx, input);
                if (body.parcelRequestId === undefined) {
                    await require('./parcelLimits').enforce(tx, businessProfileId, { ...data, size: body.size });
                }
                const requestId = body.parcelRequestId === undefined ? null :
                    await require('./parcelRequests').claim(tx, businessProfileId, body.parcelRequestId, data);
                const row = await tx.cargoParcel.create({ data: { ...data, waybillNumber: newWaybill() }, include: { transitTrip: TRIP } });
                if (requestId) await tx.parcelRequest.update({ where: { id: requestId }, data: { parcelId: row.id } });
                await note(tx, row, { step: 'CREATED', actor });
                return row;
            });
            return { parcel, handoverCode: code };
        } catch (err) {
            // The number was already used: draw another.
            if (err.code !== 'P2002' || tries >= 4) throw err;
        }
    }
}

const reasonOf = (value) => {
    const reason = typeof value === 'string' ? value.trim() : '';
    if (reason.length < 3 || reason.length > 300) throw refusal(400, 'REASON_REQUIRED', 'Say what happened, in at most 300 letters.');
    return reason;
};

async function step(tx, parcel, { status, actor, name = status, text: said = null, at = new Date(), extra = {} }) {
    const row = await tx.cargoParcel.update({
        where: { id: parcel.id },
        data: {
            status, ...extra,
            ...(status === 'LOADED' ? { loadedAt: at } : {}),
            ...(status === 'PENDING' ? { loadedAt: null } : {}),
            ...(status === 'DELIVERED' ? { deliveredAt: at } : {}),
        },
        include: { transitTrip: TRIP },
    });
    await note(tx, row, { step: name, text: said, actor, at });
    return row;
}
const outOfOrder = (parcel) => refusal(409, 'PARCEL_STEP', `This parcel is ${SAID[parcel.status]}. That step does not come next.`, { parcelStatus: parcel.status, nextSteps: NEXT[parcel.status] });

/**
 * One step. The same step again changes nothing (`changed` false). Handing
 * over this way is without the code, and the history says so.
 */
async function setStatus(prisma, input) {
    const { status, reason, actor, body = {} } = input;
    if (!Object.hasOwn(NEXT, String(status))) throw refusal(400, 'STATUS_INVALID', 'Invalid status');
    return prisma.$transaction(async (tx) => {
        const parcel = await heldForDesk(tx, input);
        checkReview(parcel, body, parcel.status === status);
        if (parcel.status === status) {
            if (status === 'DELIVERED') return deliveryReplay(tx, parcel, actor, 'WITHOUT_CODE');
            if (body.expectedUpdatedAt !== undefined && +new Date(body.expectedUpdatedAt) !== +parcel.updatedAt) {
                const last = await tx.cargoParcelEvent.findFirst({ where: { parcelId: parcel.id, ...custodyEvents }, orderBy: { at: 'desc' } });
                const stepName = status === 'PENDING' ? 'UNLOADED' : status;
                if (last?.step !== stepName || last.actorId !== actor.id || last.tripId !== parcel.transitTripId ||
                    (['RETURNED', 'LOST'].includes(status) && last.note !== reasonOf(reason))) throw changedParcel();
            }
            return { parcel, changed: false };
        }
        if (!NEXT[parcel.status].includes(status)) throw outOfOrder(parcel);
        const said = ['RETURNED', 'LOST'].includes(status) ? reasonOf(reason)
            : status === 'DELIVERED' ? HANDOVER_NOTES.WITHOUT_CODE : null;
        const row = await step(tx, parcel, { status, actor, name: status === 'PENDING' ? 'UNLOADED' : status, text: said });
        return { parcel: row, changed: true };
    });
}

/** The receiver says the code. Wrong codes are counted; five block it until a new one is made. */
async function handOver(prisma, input) {
    const { code, actor, body = {} } = input;
    const typed = String(code ?? '').replace(/\D/g, '');
    const out = await prisma.$transaction(async (tx) => {
        const parcel = await heldForDesk(tx, input);
        checkReview(parcel, body, parcel.status === 'DELIVERED');
        if (parcel.status === 'DELIVERED') {
            if (typed !== reads(parcel)) throw changedParcel();
            return deliveryReplay(tx, parcel, actor, 'CODE');
        }
        if (!NEXT[parcel.status].includes('DELIVERED')) throw outOfOrder(parcel);
        const right = reads(parcel);
        if (!right) throw refusal(409, 'NO_CODE', 'This parcel has no code. Make one, or hand it over without.');
        if (parcel.handoverTries >= MAX_TRIES) throw refusal(409, 'CODE_BLOCKED', 'Too many wrong codes. Make a new code for the receiver.');
        if (typed !== right) {
            // Counted, so this commits; the refusal is thrown outside.
            await tx.cargoParcel.update({ where: { id: parcel.id }, data: { handoverTries: { increment: 1 } } });
            return { wrong: true, triesLeft: MAX_TRIES - parcel.handoverTries - 1 };
        }
        return { parcel: await step(tx, parcel, { status: 'DELIVERED', actor, text: HANDOVER_NOTES.CODE }), changed: true };
    });
    if (out.wrong) throw refusal(409, 'CODE_WRONG', 'That code is not right.', { triesLeft: out.triesLeft });
    return out;
}

/** A new code (the receiver lost it, or it was blocked). An older parcel also gets its number. */
async function renewCode(prisma, input) {
    const { actor, body = {} } = input;
    return prisma.$transaction(async (tx) => {
        const row = await heldForDesk(tx, input);
        checkReview(row, body);
        if (CLOSED.includes(row.status)) throw outOfOrder(row);
        // Do not invalidate the receiver's new code on a lost-response retry.
        // A new review is necessary even if two writes share a millisecond.
        const previous = reads(row);
        let code = newCode();
        while (code === previous) code = newCode();
        const saved = await tx.cargoParcel.update({
            where: { id: row.id }, include: { transitTrip: TRIP },
            data: {
                handoverSealed: seal({ code }), handoverTries: 0,
                updatedAt: new Date(Math.max(Date.now(), +row.updatedAt + 1)),
                ...(row.waybillNumber ? {} : { waybillNumber: newWaybill() }),
            },
        });
        await note(tx, saved, { step: 'NEW_CODE', actor });
        return { parcel: saved, handoverCode: code };
    });
}

/** A photo of the handover, as older pages send it: on the way becomes handed over. */
async function attachProof(prisma, input) {
    const { url, actor, body = {} } = input;
    if (typeof url !== 'string' || url.length > 2048 || !/^https?:\/\/\S+$/i.test(url)) throw refusal(400, 'PROOF_INVALID', 'Add the photo of the handover.');
    return prisma.$transaction(async (tx) => {
        const parcel = await heldForDesk(tx, input);
        checkReview(parcel, body, parcel.status === 'DELIVERED');
        if (parcel.status === 'DELIVERED') {
            if (url !== parcel.proofOfDeliveryUrl) throw changedParcel();
            return deliveryReplay(tx, parcel, actor, 'PROOF_LINK');
        }
        if (parcel.status !== 'IN_TRANSIT') throw outOfOrder(parcel);
        if (parcel.proofOfDeliveryUrl && parcel.proofOfDeliveryUrl !== url) throw changedParcel();
        return { parcel: await step(tx, parcel, { status: 'DELIVERED', actor, text: HANDOVER_NOTES.PROOF_LINK, extra: { proofOfDeliveryUrl: url } }), changed: true };
    });
}

// Terminal labels are operator-entered. Never infer a matching station from
// a partial name, a vehicle assignment or the scheduled time of arrival.
const terminal = value => typeof value === 'string' ? value.trim().replace(/\s+/g, ' ').toLowerCase() : '';
const atStation = (parcel, trip, event) => parcel.status === 'IN_TRANSIT' &&
    ['ARRIVED', 'COMPLETED'].includes(trip?.status) && terminal(trip.destination) &&
    event?.step === 'ARRIVED' && event.status === 'IN_TRANSIT' && event.tripId === trip.id;

/** Record the receiving desk's acknowledgement for a connecting departure.
 * Both trips belong to this operator. This changes neither the recipient nor
 * the code and is never a delivery to the customer. */
async function transferParcel(prisma, input) {
    const { businessProfileId, body, actor } = input;
    const { fromTripId, tripId, arrivalId, origin, destination, departureAt, receivedAtStation } = body;
    if (receivedAtStation !== true || ![fromTripId, tripId, arrivalId].every(x => typeof x === 'string' && x.trim()) ||
        fromTripId === tripId || !terminal(origin) || !terminal(destination) || typeof departureAt !== 'string') {
        throw refusal(400, 'TRANSFER_REQUIRED', 'Check the waybill and confirm receipt at the connecting station.');
    }
    return prisma.$transaction(async tx => {
        // Same lock order as crew departure: trips before parcels.
        await tx.$queryRawUnsafe('SELECT "id" FROM "TransitTrip" WHERE "businessProfileId" = $1 AND "id" IN ($2, $3) ORDER BY "id" FOR UPDATE', businessProfileId, fromTripId, tripId);
        const trips = await tx.transitTrip.findMany({ where: { businessProfileId, id: { in: [fromTripId, tripId] } }, ...TRIP });
        const from = trips.find(t => t.id === fromTripId);
        const to = trips.find(t => t.id === tripId);
        if (!from || !to) throw refusal(404, 'TRIP_NOT_FOUND', 'Trip not found');
        // Waiting for either departure or the waybill can outlast the desk
        // grant. Recheck it before both a new transfer and a receipt replay.
        const parcel = await heldForDesk(tx, input);
        const arrival = await tx.cargoParcelEvent.findFirst({
            where: { parcelId: parcel.id, tripId: from.id, step: 'ARRIVED', status: 'IN_TRANSIT' },
            orderBy: { at: 'desc' },
        });
        const stale = () => refusal(409, 'TRANSFER_CHANGED', 'The parcel or departure changed. Open the parcel again.');
        if (arrival?.id !== arrivalId || terminal(to.origin) !== terminal(origin) ||
            terminal(to.destination) !== terminal(destination) || +to.departureAt !== Date.parse(departureAt)) throw stale();
        if (parcel.transitTripId === to.id && parcel.status === 'PENDING') {
            const last = await tx.cargoParcelEvent.findFirst({ where: { parcelId: parcel.id, ...custodyEvents }, orderBy: { at: 'desc' } });
            if (last?.step === 'TRANSFER' && last.tripId === to.id && last.at >= arrival.at) return { parcel, changed: false };
        }
        if (parcel.transitTripId !== from.id || !atStation(parcel, from, arrival)) throw stale();
        if (!NOT_LEFT.includes(to.status) || +to.departureAt <= Date.now() || +to.departureAt <= +arrival.at) {
            throw refusal(409, 'TRIP_CLOSED', 'Choose a later departure that has not left.');
        }
        if (terminal(from.destination) !== terminal(to.origin) || terminal(to.destination) === terminal(to.origin)) {
            throw refusal(409, 'TRANSFER_STATION', 'Choose a trip leaving the station where this parcel arrived.');
        }
        const text = `Received at ${from.destination.slice(0, 100)} for ${to.destination.slice(0, 100)}, ${saidTime(to.departureAt)}`;
        return { changed: true, parcel: await step(tx, parcel, {
            status: 'PENDING', name: 'TRANSFER', actor, text, extra: { transitTripId: to.id },
        }) };
    });
}

// Validate the complete selection, including the receiving trip. Never let
// a malformed or partial review silently turn into a legacy move.
function moveReview(ids, body, parcelIds) {
    const { expectedParcels, expectedDepartureAt, origin, destination } = body;
    if ([expectedParcels, expectedDepartureAt, origin, destination, body.expectedTripId, body.expectedUpdatedAt]
        .every(value => value === undefined)) return null;
    const invalid = () => refusal(400, 'PARCEL_VERSION_INVALID', 'Check each waybill and the onward departure again.');
    const date = new Date(typeof expectedDepartureAt === 'string' ? expectedDepartureAt : NaN);
    if (!Array.isArray(expectedParcels) || expectedParcels.length !== ids.length ||
        parcelIds.length !== ids.length || parcelIds.some(id => typeof id !== 'string' || !id.trim()) ||
        !terminal(origin) || !terminal(destination) || !Number.isFinite(+date) || date.toISOString() !== expectedDepartureAt ||
        body.expectedTripId !== undefined || body.expectedUpdatedAt !== undefined) throw invalid();
    const reviews = new Map();
    for (const review of expectedParcels) {
        if (!ids.includes(review?.id) || reviews.has(review.id) ||
            review.expectedTripId === undefined || review.expectedUpdatedAt === undefined) throw invalid();
        reviews.set(review.id, review);
    }
    return reviews;
}

/** Parcels to another trip that has not left. All of them or none. They wait to be loaded there. */
async function moveParcels(prisma, input) {
    const { businessProfileId, parcelIds, tripId, actor, body = {} } = input;
    const ids = Array.isArray(parcelIds) ? [...new Set(parcelIds.map(String))] : [];
    if (!ids.length || ids.length > MAX_MOVE) throw refusal(400, 'PARCELS_REQUIRED', `Choose 1 to ${MAX_MOVE} parcels.`);
    const reviews = moveReview(ids, body, parcelIds);
    return prisma.$transaction(async (tx) => {
        const own = { id: String(tripId || ''), businessProfileId };
        await tx.$queryRawUnsafe('SELECT "id" FROM "TransitTrip" WHERE "id" = $1 AND "businessProfileId" = $2 FOR UPDATE', own.id, businessProfileId);
        const trip = await tx.transitTrip.findFirst({ where: own, ...TRIP });
        if (!trip) throw refusal(404, 'TRIP_NOT_FOUND', 'Trip not found');
        if (reviews && (trip.departureAt.toISOString() !== body.expectedDepartureAt ||
            terminal(trip.origin) !== terminal(body.origin) || terminal(trip.destination) !== terminal(body.destination))) {
            throw refusal(409, 'TRIP_CHANGED', 'The receiving trip changed. Check the departure before moving parcels.');
        }
        if (hasLeft(trip)) throw refusal(409, 'TRIP_CLOSED', 'This trip has left or was cancelled. Choose another one.');
        // Keep one deterministic lock order for overlapping selections and
        // avoid two database reads per parcel on a full manifest.
        const selection = await tx.$queryRaw`
            SELECT id, status::text, "transitTripId", "updatedAt" FROM "CargoParcel"
            WHERE "businessProfileId" = ${businessProfileId} AND id IN (${Prisma.join(ids)})
            ORDER BY id FOR UPDATE`;
        if (selection.length !== ids.length) throw missing();
        await holdDeskAccess(tx, input);
        if (reviews) {
            for (const parcel of selection) checkReview(parcel, reviews.get(parcel.id));
        }
        const moved = [];
        for (const parcel of selection) {
            if (parcel.transitTripId === trip.id) continue;
            if (!['PENDING', 'LOADED', 'IN_TRANSIT'].includes(parcel.status)) throw outOfOrder(parcel);
            if (parcel.status === 'IN_TRANSIT' && await tx.cargoParcelEvent.findFirst({
                where: { parcelId: parcel.id, tripId: parcel.transitTripId, step: 'ARRIVED', status: 'IN_TRANSIT' },
                select: { id: true },
            })) throw refusal(409, 'TRANSFER_REQUIRED', 'This parcel arrived. Confirm receipt at the station before sending it on.');
            moved.push(await step(tx, parcel, {
                status: 'PENDING', name: 'MOVED', actor, text: `To ${trip.origin} to ${trip.destination}, ${saidTime(trip.departureAt)}`, extra: { transitTripId: trip.id },
            }));
        }
        return { trip, parcels: moved };
    }, { timeout: 30000 });
}

// ── Along with the trip ──────────────────────────────────────────────────────

/** Parcels still on a trip that was cancelled, for somebody to move. */
const waitingOn = async (db, { businessProfileId, tripId }) => (await db.cargoParcel.findMany({
    where: { businessProfileId, transitTripId: tripId, status: { in: ['PENDING', 'LOADED', 'IN_TRANSIT'] } }, orderBy: { createdAt: 'asc' },
})).map((p) => ({ id: p.id, waybillNumber: p.waybillNumber, description: p.description, receiverName: p.receiverName, weightKg: p.weightKg, status: p.status }));

/** The breakdown swap took these parcels along (services/transitTripReassign). */
const noteSwap = (tx, { parcels, tripId, actor = null }) => (parcels.length ? tx.cargoParcelEvent.createMany({
    data: parcels.map((p) => ({ parcelId: p.id, step: 'MOVED', status: p.status, tripId, note: 'The coach was changed', ...by(actor) })),
}) : null);

/**
 * Inside the crew's tap (services/transitTripStatusService): the coach left,
 * so what is loaded is on the way; or it arrived. Returns the parcels whose
 * people hear of it, after the commit, with tellParcels.
 */
async function alongWithTrip(tx, { trip, event, at, actorUserId }) {
    if (!['DEPARTED', 'ARRIVED'].includes(event)) return [];
    const left = event === 'DEPARTED';
    const where = { transitTripId: trip.id, status: left ? 'LOADED' : 'IN_TRANSIT' };
    if (!await tx.cargoParcel.count({ where })) return [];
    // Held, then read: one taken off the coach at this moment is not on the way.
    await tx.$queryRawUnsafe('SELECT "id" FROM "CargoParcel" WHERE "transitTripId" = $1 ORDER BY "id" FOR UPDATE', trip.id);
    const parcels = await tx.cargoParcel.findMany({ where });
    if (!parcels.length) return [];
    if (left) await tx.cargoParcel.updateMany({ where: { id: { in: parcels.map((p) => p.id) }, status: 'LOADED' }, data: { status: 'IN_TRANSIT' } });
    await tx.cargoParcelEvent.createMany({
        data: parcels.map((p) => ({ parcelId: p.id, step: left ? 'IN_TRANSIT' : 'ARRIVED', status: 'IN_TRANSIT', tripId: trip.id, at, ...by({ id: actorUserId }) })),
    });
    return parcels.map((p) => ({ ...p, status: 'IN_TRANSIT', transitTrip: trip }));
}

// ── Sender and receiver ──────────────────────────────────────────────────────

// Push previews may be visible on a locked phone. Only the signed-in parcel
// view should show the contents, itinerary, waybill or collection code.
const NOTICE = {
    CREATED: {
        title: { SENDER: 'Your parcel is with the operator', RECEIVER: 'A parcel is coming to you' },
        body: 'Open your parcels to check the journey.',
    },
    IN_TRANSIT: { title: 'The parcel is on the way', body: 'Open your parcels to track its progress.' },
    ARRIVED: {
        title: { SENDER: 'The parcel has arrived', RECEIVER: 'Your parcel has arrived' },
        body: { SENDER: 'The parcel is ready for collection.', RECEIVER: 'Open your parcels for the collection code.' },
    },
    DELIVERED: { title: 'The parcel was handed over', body: 'Open your parcels for the handover details.' },
    RETURNED: { title: 'The parcel was returned', body: 'Open your parcels for the return details.' },
    LOST: { title: 'The operator is looking for the parcel', body: 'Contact the operator for an update.' },
    MOVED: { title: 'The parcel goes with another coach', body: 'Open your parcels to check the new departure.' },
    TRANSFER: { title: 'Your parcel is at a connecting station', body: 'Open your parcels to see the next departure.' },
    NEW_CODE: { title: 'New code for your parcel', body: 'Open your parcels to see the code.', only: 'RECEIVER' },
};

/** After the commit, to whoever of the two has an account. Never throws. `notify` is the app's notification service. */
async function tellParcels(notify, parcels, kind) {
    if (!notify) return 0;
    const app = { get: (key) => (key === 'notificationService' ? notify : undefined) };
    let told = 0;
    for (const parcel of parcels) {
        const words = NOTICE[kind];
        const people = [['RECEIVER', parcel.receiverUserId], ['SENDER', parcel.senderUserId]].filter(([who, id]) => id && (!words.only || words.only === who));
        const seen = new Set();
        for (const [who, userId] of people) {
            if (seen.has(userId)) continue;
            seen.add(userId);
            const say = (x) => (typeof x === 'string' ? x : x[who]);
            const sent = await tellPerson(app, {
                userId, title: say(words.title), body: say(words.body),
                payload: { route: '/marketplace/transit/my-trips', action: 'OPEN_PARCEL', type: 'PARCEL_UPDATE', parcelId: parcel.id },
            });
            if (sent) told += 1;
        }
    }
    return told;
}

const SHOWN = {
    CREATED: () => 'Given to the operator', LOADED: () => 'On the coach', UNLOADED: () => 'Back at the station', IN_TRANSIT: () => 'On the way',
    ARRIVED: () => 'Arrived', DELIVERED: () => 'Handed over', RETURNED: () => 'Returned to the sender', LOST: () => 'The operator is looking for it',
    MOVED: () => 'Moved to another coach',
    TRANSFER: () => 'Received at a connecting station for the next trip',
};

/** A parcel as its sender or receiver sees it: no phone number, no price, no staff names or notes. */
const ownView = (row, userId, detail = false) => {
    const receiver = row.receiverUserId === userId;
    const open = detail && !CLOSED.includes(row.status);
    const blocked = open && Boolean(row.handoverSealed) && row.handoverTries >= MAX_TRIES;
    const steps = row.events.filter(e => Object.hasOwn(SHOWN, e.step)).map(e => {
        const entry = { step: e.step, text: SHOWN[e.step](), at: e.at };
        // A later attachment is not evidence of how the handover happened.
        if (detail && row.status === 'DELIVERED' && e.step === 'DELIVERED' && e.status === row.status
            && row.deliveredAt && +e.at === +row.deliveredAt) {
            const method = Object.keys(HANDOVER_NOTES).find(key => HANDOVER_NOTES[key] === e.note);
            if (method) entry.handoverMethod = method;
        }
        return entry;
    });
    return {
        id: row.id,
        waybillNumber: row.waybillNumber,
        you: receiver ? 'RECEIVER' : 'SENDER',
        status: row.status,
        description: row.description,
        senderName: row.senderName,
        receiverName: row.receiverName,
        operator: { id: row.businessProfile.id, name: row.businessProfile.businessName, logoUrl: row.businessProfile.logoUrl || null },
        trip: row.transitTrip,
        // To say at handover; the sender may pass it on.
        handoverCode: open && !blocked ? reads(row) : null,
        ...(blocked ? { codeBlocked: true } : {}),
        steps,
        createdAt: row.createdAt,
    };
};
const OWN = { transitTrip: TRIP, events: { where: custodyEvents, orderBy: { at: 'asc' } }, businessProfile: { select: { id: true, businessName: true, logoUrl: true } } };
const mine = (userId) => ({ OR: [{ receiverUserId: userId }, { senderUserId: userId }] });

const boundary = require('./parcelBoundary');

async function myParcels(db, { userId, cursor }) {
    // Both predicates use OR internally. A cursor can only narrow membership.
    const rows = await db.cargoParcel.findMany({
        where: { AND: [mine(userId), boundary(cursor, 'desc')] },
        include: OWN, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 51,
    });
    const last = rows[49];
    return {
        parcels: rows.slice(0, 50).map(row => ownView(row, userId)),
        nextCursor: rows.length > 50 ? last.createdAt.toISOString() + '~' + last.id : null,
    };
}

async function myParcel(db, { userId, parcelId }) {
    const row = await db.cargoParcel.findFirst({ where: { id: String(parcelId), ...mine(userId) }, include: OWN });
    if (!row) throw missing();
    return ownView(row, userId, true);
}

// ── Reading, for the business ────────────────────────────────────────────────

async function listParcels(db, { businessProfileId, tripId, status, waybill }) {
    const number = typeof waybill === 'string' ? waybill.trim().toUpperCase() : '';
    const rows = await db.cargoParcel.findMany({
        where: {
            businessProfileId,
            ...(tripId ? { transitTripId: String(tripId) } : {}),
            ...(Object.hasOwn(NEXT, String(status)) ? { status } : {}),
            ...(number ? { waybillNumber: number.startsWith('W-') ? number : `W-${number}` } : {}),
        },
        include: { transitTrip: TRIP }, orderBy: { createdAt: 'desc' },
    });
    return rows.map(parcelView);
}

// This is an internal second-person review of the delivery record. Never
// resolve arbitrary URLs, confirm an identity or append a customer step.
const reviewRecord = (row, events, actor) => {
    if (row.status !== 'DELIVERED' || !row.deliveredAt) return null;
    const matches = events.filter(e => e.step === 'DELIVERED' && e.status === row.status &&
        e.tripId === row.transitTripId && +e.at === +row.deliveredAt);
    if (matches.length !== 1 || !matches[0].actorId) return null;
    const delivery = matches[0];
    const method = Object.keys(HANDOVER_NOTES).find(key => HANDOVER_NOTES[key] === delivery.note);
    if (!method) return null;
    const checked = events.find(e => e.step === 'HANDOVER_CHECKED');
    const flagged = events.find(e => e.step === 'HANDOVER_FLAGGED');
    return {
        deliveryId: delivery.id,
        method,
        state: checked ? 'CHECKED' : flagged ? 'FOLLOW_UP' : 'PENDING',
        version: checked?.id || flagged?.id || delivery.id,
        independent: Boolean(actor?.id && String(actor.id) !== String(delivery.actorId)),
    };
};

async function reviewHandover(prisma, input) {
    const { actor, body } = input;
    const { deliveryId, version, decision } = body;
    if (!['CHECKED', 'FOLLOW_UP'].includes(decision) || typeof version !== 'string' || typeof deliveryId !== 'string') {
        throw refusal(400, 'REVIEW_REQUIRED', 'Choose a handover record and a review outcome.');
    }
    return prisma.$transaction(async tx => {
        const parcel = await heldForDesk(tx, input);
        const events = await tx.cargoParcelEvent.findMany({ where: { parcelId: parcel.id } });
        const review = reviewRecord(parcel, events, actor);
        const stale = () => refusal(409, 'REVIEW_CHANGED', 'Refresh the parcel to see its current handover record.');
        if (!review || deliveryId !== review.deliveryId) throw stale();
        if (!review.independent) throw refusal(403, 'SECOND_REVIEWER', 'Another member of the cargo team must review this handover.');
        if (review.state === decision) return { changed: false, review };
        if (review.state === 'CHECKED' || review.version !== version) throw stale();
        const entry = await note(tx, parcel, {
            step: decision === 'CHECKED' ? 'HANDOVER_CHECKED' : 'HANDOVER_FLAGGED', actor,
        });
        return { changed: true, review: reviewRecord(parcel, [...events, entry], actor) };
    });
}

async function openParcel(db, { businessProfileId, parcelId, actor, priceHistory = false }) {
    const row = await db.cargoParcel.findFirst({
        where: { id: String(parcelId), businessProfileId }, include: {
            transitTrip: TRIP, events: { where: priceHistory ? {} : custodyEvents, orderBy: { at: 'asc' } },
        },
    });
    if (!row) throw missing();
    const parcel = parcelView(row);
    const arrival = row.events.findLast(e => atStation(row, row.transitTrip, e));
    if (arrival) parcel.transferArrivalId = arrival.id;
    const review = reviewRecord(row, row.events, actor);
    if (review) parcel.handoverReview = review;
    return { parcel, history: row.events.map(eventView) };
}

async function setPrice(db, input) {
    const { priceGhs } = input;
    if (!isSent(priceGhs)) throw refusal(400, 'CEDI_AMOUNT_INVALID', 'priceGhs is required.');
    const amount = cediPrice(priceGhs);
    return db.$transaction(async tx => {
        const parcel = await heldForDesk(tx, input);
        checkReview(parcel, input.body || {});
        const previous = parcel.priceGhs;
        if (previous != null && previous.eq(amount)) return (await openParcel(tx, input)).parcel;
        if (previous != null && CLOSED.includes(parcel.status)) {
            throw refusal(409, 'PARCEL_PRICE_CLOSED', 'The recorded price of a delivered or returned parcel cannot change.');
        }
        const at = new Date(Math.max(Date.now(), +parcel.updatedAt + 1));
        await tx.cargoParcel.update({ where: { id: parcel.id }, data: { priceGhs: amount, updatedAt: at } });
        await note(tx, parcel, {
            step: previous == null ? 'PRICE_RECORDED' : 'PRICE_CHANGED', actor: input.actor, at,
            text: previous == null ? `GHS ${amount.toFixed(2)}` : `GHS ${previous.toFixed(2)} to GHS ${amount.toFixed(2)}`,
        });
        return (await openParcel(tx, input)).parcel;
    });
}

module.exports = {
    NEXT, parcelView, addParcel, setStatus, handOver, renewCode, attachProof, moveParcels, waitingOn, noteSwap, alongWithTrip, tellParcels,
    myParcels, myParcel, listParcels, openParcel, setPrice, transferParcel, reviewHandover,
};
