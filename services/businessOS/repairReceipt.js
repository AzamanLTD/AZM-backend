'use strict';

const { seal, read } = require('../externalPaymentStore');

function refuse(status, code, message) {
    throw Object.assign(new Error(message), { status, code });
}

const sealed = (file) => seal({ mime: file.mimetype, image: file.buffer.toString('base64') });
const unavailable = () => refuse(404, 'RECEIPT_UNAVAILABLE', 'This receipt is unavailable.');
const whole = (value) => Number.isInteger(value) && value >= 1 && value <= 2147483647;

// The entry within this business, whether the person owns the business (or is an
// admin working as its owner: services/businessActor testingOwnerId), and the
// version of its current receipt: 0 is none, 1 the first one, 2 and up a correction.
async function entry(db, { businessId, maintenanceId, revision, userId, asOwner = false }) {
    if (!businessId || !userId) refuse(403, 'WORKPLACE_REQUIRED', 'Choose a workplace.');
    if (!whole(revision)) refuse(400, 'INVALID_REVISION', 'Choose a service entry.');
    const event = await db.vehicleRepairEvent.findFirst({
        where: {
            maintenanceId, revision, maintenance: { businessProfileId: businessId },
            action: { in: ['QUOTE', 'COMPLETE'] },
        },
        select: {
            maintenance: { select: { businessProfile: { select: { userId: true } } } },
            receipt: { select: { corrections: { orderBy: { version: 'desc' }, take: 1, select: { version: true } } } },
        },
    });
    if (!event) unavailable();
    return {
        owner: asOwner === true || event.maintenance.businessProfile.userId === userId,
        current: event.receipt ? event.receipt.corrections[0]?.version ?? 1 : 0,
    };
}

// A receipt is evidence for one particular price. A later quote has a new
// revision and cannot replace the receipt for an earlier one.
async function attach(db, input) {
    const { maintenanceId, revision, userId, file } = input;
    const { current } = await entry(db, input);
    const conflict = () => refuse(409, 'RECEIPT_EXISTS', 'This entry already has a receipt. Refresh the journal.');
    if (current) conflict();
    try {
        await db.vehicleRepairReceipt.create({
            data: { maintenanceId, revision, uploadedBy: userId, sealedImage: sealed(file) },
            select: { revision: true },
        });
    } catch (error) {
        if (error.code === 'P2002') conflict();
        throw error;
    }
    return { revision, hasReceipt: true };
}

// The current picture, or an earlier one by version. A picture the owner
// corrected may belong to somebody else's service, so only the owner sees it.
async function view(db, input) {
    const { maintenanceId, revision, version } = input;
    if (version !== undefined && !whole(version)) refuse(400, 'INVALID_VERSION', 'Choose a receipt version.');
    const { owner, current } = await entry(db, input);
    const wanted = version ?? current;
    if (!current || wanted > current) unavailable();
    if (wanted < current && !owner) refuse(403, 'OWNER_REQUIRED', 'Only the business owner can open a corrected receipt.');
    const select = { sealedImage: true };
    const row = wanted === 1
        ? await db.vehicleRepairReceipt.findUnique({ where: { maintenanceId_revision: { maintenanceId, revision } }, select })
        : await db.vehicleRepairReceiptCorrection.findUnique({
            where: { maintenanceId_revision_version: { maintenanceId, revision, version: wanted } }, select,
        });
    if (!row) unavailable();
    const { mime, image } = read(row.sealedImage);
    return { revision, version: wanted, mime, image };
}

// A receipt attached to the wrong entry is corrected by adding the right one
// with a reason. Nothing stored is changed: not the earlier pictures, the entry,
// its amount, the owner's decision or the journal version.
async function correct(db, input) {
    const { maintenanceId, revision, userId, username, file, expectedVersion } = input;
    const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
    const { owner, current } = await entry(db, input);
    if (!owner) refuse(403, 'OWNER_REQUIRED', 'Only the business owner can correct a receipt.');
    if (!whole(expectedVersion)) refuse(400, 'INVALID_VERSION', 'Open the current receipt before correcting it.');
    if (!reason || reason.length > 300) refuse(400, 'INVALID_REASON', 'Say why this receipt is being corrected, in at most 300 characters.');
    if (!current) unavailable();
    const changed = () => refuse(409, 'RECEIPT_CHANGED', 'This receipt was corrected meanwhile. Refresh the journal and open it again.');
    if (expectedVersion !== current) changed();
    const version = expectedVersion + 1;
    try {
        await db.vehicleRepairReceiptCorrection.create({
            data: {
                maintenanceId, revision, version, reason, correctedBy: userId,
                actor: username?.slice(0, 120) || 'Owner', sealedImage: sealed(file),
            },
            select: { version: true },
        });
    } catch (error) {
        if (error.code === 'P2002') changed();
        throw error;
    }
    return { revision, version, hasReceipt: true };
}

module.exports = { attach, view, correct };
