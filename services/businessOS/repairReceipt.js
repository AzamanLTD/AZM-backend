'use strict';

const { seal, read } = require('../externalPaymentStore');

function refuse(status, code, message) {
    throw Object.assign(new Error(message), { status, code });
}

// A receipt is evidence for one particular price. A later quote has a new
// revision and cannot replace the receipt for an earlier one.
async function repairReceipt(db, { businessId, maintenanceId, revision, userId, file }) {
    if (!businessId || !userId) refuse(403, 'WORKPLACE_REQUIRED', 'Choose a workplace.');
    if (!Number.isInteger(revision) || revision < 1 || revision > 2147483647) {
        refuse(400, 'INVALID_REVISION', 'Choose a service entry.');
    }
    const event = await db.vehicleRepairEvent.findFirst({
        where: {
            maintenanceId, revision, maintenance: { businessProfileId: businessId },
            action: { in: ['QUOTE', 'COMPLETE'] },
        },
        select: { revision: true, receipt: { select: file ? { revision: true } : { sealedImage: true } } },
    });
    if (!event || (!file && !event.receipt)) {
        refuse(404, 'RECEIPT_UNAVAILABLE', 'This receipt is unavailable.');
    }
    if (!file) {
        const { mime, image } = read(event.receipt.sealedImage);
        return { revision, mime, image };
    }
    const conflict = () => refuse(409, 'RECEIPT_EXISTS', 'This entry already has a receipt. Refresh the journal.');
    if (event.receipt) conflict();
    const sealedImage = seal({ mime: file.mimetype, image: file.buffer.toString('base64') });
    try {
        await db.vehicleRepairReceipt.create({
            data: { maintenanceId, revision, uploadedBy: userId, sealedImage },
            select: { revision: true },
        });
    } catch (error) {
        if (error.code === 'P2002') conflict();
        throw error;
    }
    return { revision, hasReceipt: true };
}

module.exports = repairReceipt;
