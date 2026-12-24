'use strict';

const { parseCediAmount } = require('../cediAmount');

function reject(statusCode, code, message) {
    throw Object.assign(new Error(message), { statusCode, code });
}

function field(value, limit, required = false) {
    if (value == null && !required) return null;
    if (typeof value !== 'string' || value.trim().length > limit || (required && !value.trim())) {
        reject(400, 'INVALID_REPAIR_FIELD', 'Check the workshop and note.');
    }
    return value.trim() || null;
}

const states = { QUOTE: 'QUOTED', APPROVE: 'APPROVED', DECLINE: 'DECLINED', COMPLETE: 'COMPLETED' };
const actions = {
    OPEN: ['QUOTE', 'COMPLETE'], QUOTED: ['QUOTE', 'APPROVE', 'DECLINE'],
    DECLINED: ['QUOTE'], APPROVED: ['COMPLETE'], COMPLETED: [],
};

function present(record, user, asOwner) {
    const events = record.repairEvents.map(({ revision, action, actor, at, amountGhs, workshop, note, receipt }) => ({
        revision, hasReceipt: Boolean(receipt),
        receiptVersion: receipt ? receipt.corrections.at(-1)?.version ?? 1 : null,
        receiptCorrections: receipt?.corrections ?? [],
        action, actor, at, amountGhs: amountGhs?.toFixed(2) ?? null, workshop, note,
    }));
    const status = record.status === 'COMPLETED' ? 'COMPLETED'
        : events.length ? states[events.at(-1).action] : 'OPEN';
    return {
        recordId: record.id, owner: asOwner || record.businessProfile.userId === user.id,
        version: record.journalVersion, status, events,
        actualGhs: status === 'COMPLETED' ? record.costGhs?.toFixed(2) ?? null : null,
    };
}

module.exports = async function repairJournal(db, { businessId, recordId, user, command = null, asOwner = false }) {
    const where = { id: recordId, businessProfileId: businessId };
    const load = async (tx) => {
        const record = await tx.vehicleMaintenance.findFirst({
            where, select: {
                id: true, status: true, costGhs: true, journalVersion: true,
                businessProfile: { select: { userId: true } },
                repairEvents: {
                    orderBy: { revision: 'asc' },
                    include: { receipt: { select: { corrections: {
                        orderBy: { version: 'asc' },
                        select: { version: true, actor: true, at: true, reason: true },
                    } } } },
                },
            },
        });
        if (!record) reject(404, 'REPAIR_NOT_FOUND', 'Maintenance record not found.');
        if (record.journalVersion !== record.repairEvents.length) {
            reject(409, 'REPAIR_CHANGED', 'Refresh the repair journal.');
        }
        return present(record, user, asOwner);
    };
    if (command === null) return load(db);
    return db.$transaction(async (tx) => {
        const journal = await load(tx);
        const { action, version } = command;
        if (version !== journal.version) reject(409, 'REPAIR_CHANGED', 'Refresh the repair journal.');
        if (!actions[journal.status]?.includes(action)) {
            reject(409, 'REPAIR_STEP', 'This action is no longer available.');
        }
        if ((action === 'APPROVE' || action === 'DECLINE') && !journal.owner) {
            reject(403, 'OWNER_REQUIRED', 'Only the business owner can decide a quote.');
        }
        const quote = action === 'QUOTE';
        const complete = action === 'COMPLETE';
        const workshop = quote ? field(command.workshop, 120, true) : null;
        const note = field(command.note, 300);
        let amountGhs = null;
        if (quote || complete) {
            if (typeof command.amountGhs !== 'string') reject(400, 'INVALID_AMOUNT', 'Enter a cedi amount.');
            amountGhs = parseCediAmount(command.amountGhs, quote ? 'Quote' : 'Actual cost', { allowZero: complete });
        }
        const at = new Date();
        const outcome = await tx.vehicleMaintenance.updateMany({
            where: { ...where, journalVersion: version, status: { not: 'COMPLETED' } },
            data: {
                journalVersion: { increment: 1 },
                ...(complete ? { status: 'COMPLETED', completedDate: at, costGhs: amountGhs } : {}),
            },
        });
        if (outcome.count !== 1) reject(409, 'REPAIR_CHANGED', 'Refresh the repair journal.');
        await tx.vehicleRepairEvent.create({
            data: {
                maintenanceId: recordId, revision: version + 1, action, at, amountGhs, workshop, note,
                actorId: user.id, actor: user.username?.slice(0, 120) || (journal.owner ? 'Owner' : 'Staff'),
            },
        });
        return load(tx);
    });
};
