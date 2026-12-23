// services/accountDeletion/inboundFunds.js
// =============================================================================
// Settling a hold. An UnresolvedInboundFund row is money that arrived for, or was
// owed back to, a closed account and was NOT credited. A person at Azaman returns
// it by hand (outside this product: through the provider) and then records here
// what was done. This service moves no money. It records the decision once.
//
// One hold can be settled once: the change is a single conditional write that
// only succeeds while the row is still OPEN, so two admins (or one admin
// clicking twice) cannot both record a refund for the same hold. Sending the
// identical decision again returns the existing record unchanged.
// =============================================================================
'use strict';

const { audit } = require('../../utils/audit');
const { AccountDeletionError } = require('./setting');

const RESOLUTIONS = Object.freeze(['REFUNDED', 'DISMISSED']);

function clean(v, max) {
    return typeof v === 'string' ? v.trim().slice(0, max) : '';
}

async function resolveFund(prisma, { id, adminId, adminName, body, ipAddress, now = new Date() }) {
    const b = body && typeof body === 'object' ? body : {};
    const resolution = String(b.resolution || '').toUpperCase();
    if (!RESOLUTIONS.includes(resolution)) {
        throw new AccountDeletionError('INVALID_RESOLUTION', `resolution must be one of ${RESOLUTIONS.join(', ')}.`, 400, { allowed: RESOLUTIONS });
    }
    const refundReference = clean(b.refundReference, 120);
    const note = clean(b.note, 300);
    if (resolution === 'REFUNDED' && !refundReference) {
        throw new AccountDeletionError('REFUND_REFERENCE_REQUIRED', 'Say where the refund was made: send refundReference (the provider or bank reference).', 400);
    }
    if (resolution === 'DISMISSED' && !note) {
        throw new AccountDeletionError('NOTE_REQUIRED', 'Say why the hold is dismissed: send a note.', 400);
    }

    return prisma.$transaction(async (tx) => {
        const row = await tx.unresolvedInboundFund.findUnique({ where: { id: String(id) } });
        if (!row) throw new AccountDeletionError('NOT_FOUND', 'No such held amount.', 404);
        // The single conditional write: only an OPEN row can be settled, by one caller.
        const won = await tx.unresolvedInboundFund.updateMany({
            where: { id: row.id, status: 'OPEN' },
            data: { status: resolution, resolvedAt: now, resolvedById: adminId, resolutionNote: note || null, refundReference: refundReference || null },
        });
        if (won.count !== 1) {
            const current = await tx.unresolvedInboundFund.findUnique({ where: { id: row.id } });
            const same = current && current.status === resolution && (current.refundReference || '') === refundReference;
            if (same) return { fund: current, replayed: true };
            throw new AccountDeletionError('ALREADY_RESOLVED', `This held amount is already ${current ? current.status : 'settled'}; it cannot be settled again.`, 409);
        }
        await audit(tx, {
            actorId: adminId, actorName: adminName, action: 'ACCOUNT_DELETION_FUND_RESOLVED', targetType: 'SYSTEM', targetId: row.id,
            metadata: { resolution, amount: String(row.amount), currency: row.currency, source: row.source, providerRef: row.providerRef, refundReference: refundReference || null }, ipAddress,
        }, { throwOnError: true });
        const fund = await tx.unresolvedInboundFund.findUnique({ where: { id: row.id } });
        return { fund, replayed: false };
    });
}

module.exports = { resolveFund, RESOLUTIONS };
