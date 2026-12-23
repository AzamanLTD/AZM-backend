// middleware/kycLimitTargets.js
// =============================================================================
// What a limit-based KYC route is about to charge, as the SERVER knows it.
// Each resolver is handed to requireKyc(action, { limit: { kind, resolve } })
// and answers { currency, amountGhs } or null (null keeps the hard refusal).
// None of them trusts a figure for a payment from the request: a payment's
// amount comes from the stored order or escrow row. A deposit has no stored
// row yet, so its amount is the one the customer is asking the provider for,
// which is exactly the amount the deposit controller then uses.
// =============================================================================
'use strict';

const { Prisma } = require('@prisma/client');

/** Escrow funding: the stored escrow's cedi price plus fee, only when it is the caller's own cedi escrow. */
async function escrowFundTarget(req, prisma) {
    const escrowId = req.body && req.body.escrowId;
    if (!escrowId || typeof escrowId !== 'string' || !prisma || !prisma.smartEscrow) return null;
    const row = await prisma.smartEscrow.findUnique({
        where: { id: escrowId },
        select: { currency: true, amountGhs: true, feeGhs: true, payerId: true },
    });
    if (!row || row.payerId !== req.user.id) return null;
    if (row.currency !== 'GHS') return { currency: row.currency || 'USDC', amountGhs: null };
    if (row.amountGhs == null) return null;
    const total = new Prisma.Decimal(String(row.amountGhs)).plus(new Prisma.Decimal(String(row.feeGhs == null ? 0 : row.feeGhs)));
    return { currency: 'GHS', amountGhs: total.toFixed(2) };
}

/**
 * A wallet payment whose price the service works out inside its transaction
 * (a booking, a seat, a shared-bill share): cedi, amount checked there.
 * The transaction refuses a USDC funding source for a limited account.
 */
async function cediPaymentTarget() {
    return { currency: 'GHS', amountGhs: null };
}

/** A deposit: the cedi amount being asked for, read the way the deposit's own schema reads it. */
function depositTarget({ amountFields = ['amountGhs', 'amount'], currencyField = null } = {}) {
    return async (req) => {
        const body = req.body && typeof req.body === 'object' ? req.body : {};
        if (currencyField && body[currencyField] !== undefined && String(body[currencyField]).toUpperCase() !== 'GHS') return null;
        let raw;
        for (const f of amountFields) {
            if (body[f] !== undefined && body[f] !== null && body[f] !== '') { raw = body[f]; break; }
        }
        const n = Number(raw);
        // A missing or unreadable amount is left for the route's own validation
        // to refuse; here it only has to leave some room.
        if (raw === undefined || !Number.isFinite(n) || n <= 0) return { currency: 'GHS', amountGhs: null };
        return { currency: 'GHS', amountGhs: new Prisma.Decimal(String(n)).toFixed(2, Prisma.Decimal.ROUND_UP) };
    };
}

module.exports = { escrowFundTarget, cediPaymentTarget, depositTarget };
