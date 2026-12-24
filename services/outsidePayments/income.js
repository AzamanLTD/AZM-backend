'use strict';

// The business's own income book (BusinessLedgerEntry) for money paid to it
// outside Azaman. It records what the shop says it received and moves nothing.
// A bill has one entry at a time: writing again adds nothing, and taking it back
// writes the exact opposite beside it (businessLedgerService: rows are never
// changed or deleted). The caller holds the bill's row.

const { Prisma } = require('@prisma/client');

// Which entries were taken back is read from the reversals, not marked on the entry.
async function standingEntry(tx, { business, sourceType, sourceId }) {
    const entry = await tx.businessLedgerEntry.findFirst({
        where: { businessProfileId: business, sourceType, sourceId, reversalOfId: null }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });
    if (!entry) return null;
    const back = await tx.businessLedgerEntry.findUnique({ where: { reversalOfId: entry.id }, select: { id: true } });
    return back ? null : entry;
}

async function addIncome(tx, { business, sourceType, sourceId, category, description, amount, metadata = {} }) {
    if (await standingEntry(tx, { business, sourceType, sourceId })) return false;
    await tx.businessLedgerEntry.create({
        data: {
            businessProfileId: business, type: 'INCOME', category, description: String(description).slice(0, 500),
            currency: 'GHS', amount: null, amountGhs: new Prisma.Decimal(amount), sourceType, sourceId,
            metadata: { ...metadata, paidOutsideAzaman: true },
        },
    });
    return true;
}

async function takeBackIncome(tx, { business, sourceType, sourceId, reason }) {
    const entry = await standingEntry(tx, { business, sourceType, sourceId });
    if (!entry) return false;
    await tx.businessLedgerEntry.create({
        data: {
            businessProfileId: business, type: entry.type, category: entry.category,
            description: `Reversal: ${entry.description}`.slice(0, 500),
            currency: 'GHS', amount: null, amountGhs: new Prisma.Decimal(entry.amountGhs).neg(), sourceType, sourceId,
            reversalOfId: entry.id,
            metadata: { reversal: true, reversalOf: entry.id, reversalReason: reason, reversedCurrency: 'GHS', paidOutsideAzaman: true },
        },
    });
    return true;
}

module.exports = { addIncome, takeBackIncome };
