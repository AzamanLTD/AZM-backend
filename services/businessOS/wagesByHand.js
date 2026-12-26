// services/businessOS/wagesByHand.js
// =============================================================================
// Wages the business paid itself: in cash, by mobile money or at the bank.
//
// Azaman moves nothing here and asks no provider. The business says "I paid
// this", the payslip reads paid, and the wage goes into the business's own
// books as a cedi cost. Said by mistake, it is taken back: the payslip waits
// again and the books get the exact opposite entry (never an erased one).
//
// Only a figure known in cedis can be marked, and only the figure the person
// saw: if the pay was worked out again in between, they look once more.
// =============================================================================
'use strict';

const { Prisma } = require('@prisma/client');
const { BusinessLedgerService } = require('./businessLedgerService');
const { periodRange } = require('./cediPay');

const HOW = Object.freeze({ CASH: 'in cash', MOMO: 'by mobile money', BANK: 'by bank' });
const MOST_AT_ONCE = 200;

const refuse = (statusCode, code, message) => Object.assign(new Error(message), { statusCode, code });
const MONTH = new Intl.DateTimeFormat('en-GB', { month: 'long', year: 'numeric' });
/** "2026-12" → "December 2026" */
const monthName = (period) => { const range = periodRange(period); return range ? MONTH.format(range.from) : String(period); };
const plain = (value) => (value && typeof value === 'object' && !Array.isArray(value) ? value : {});
const isCedis = (value) => typeof value === 'string' && /^\d{1,16}(\.\d{1,2})?$/.test(value);

/** Reads the record with its row held, so two people cannot decide it at the same time. */
async function held(tx, businessProfileId, id) {
    await tx.$queryRaw`SELECT "id" FROM "PayrollRecord" WHERE "id" = ${id} AND "businessProfileId" = ${businessProfileId} FOR UPDATE`;
    const record = await tx.payrollRecord.findFirst({ where: { id, businessProfileId } });
    if (!record) throw refuse(404, 'PAYROLL_NOT_FOUND', 'This payslip was not found.');
    return record;
}

async function markOne(prisma, { businessProfileId, id, net, how, by }) {
    return prisma.$transaction(async (tx) => {
        const record = await held(tx, businessProfileId, id);
        if (record.status === 'PROCESSED') throw refuse(409, 'WAGES_ALREADY_PAID', 'This is already marked as paid.');
        if (record.status !== 'PENDING') throw refuse(409, 'WAGES_NOT_WAITING', 'This payslip is not waiting to be paid.');
        if (record.netAmountGhs === null) {
            throw refuse(409, 'WAGES_NOT_IN_CEDIS', 'What is left to pay is not known in cedis. Set this person\'s pay in cedis and work the month out again.');
        }
        const owed = new Prisma.Decimal(record.netAmountGhs);
        if (!owed.equals(new Prisma.Decimal(net))) throw refuse(409, 'WAGES_CHANGED', 'The pay was worked out again. Look at the new figure first.');

        const at = new Date();
        const paid = await tx.payrollRecord.update({
            where: { id },
            data: { status: 'PROCESSED', paidAt: at, failureReason: null, breakdown: { ...plain(record.breakdown), paidByHand: { how, at: at.toISOString() } } },
        });
        // A month without hours has nothing to write in the books.
        if (owed.gt(0)) {
            await new BusinessLedgerService(tx).createEntry({
                businessProfileId, type: 'PAYROLL', category: 'Wages', currency: 'GHS', amountGhs: owed.toFixed(2),
                description: `Wages for ${monthName(record.period)}, paid ${HOW[how]}`,
                sourceType: 'PAYROLL', sourceId: id,
                metadata: { employeeId: record.employeeId, period: record.period, paidByHand: how, writtenBy: by },
            });
        }
        return paid;
    });
}

/**
 * Marks what the business paid itself. `records`: [{ id, net }], net being the
 * cedis the person saw ("2000.00"). Each stands on its own: one that is refused
 * does not hold back the others. Answers [{ id, status, record | code, message }].
 */
async function markPaidByHand(prisma, { businessProfileId, records, how, by }) {
    if (typeof how !== 'string' || !Object.hasOwn(HOW, how)) throw refuse(400, 'INVALID_HOW', 'Say how it was paid: cash, mobile money or bank.');
    if (!Array.isArray(records) || records.length === 0) throw refuse(400, 'NOTHING_CHOSEN', 'Choose who was paid.');
    if (records.length > MOST_AT_ONCE) throw refuse(400, 'TOO_MANY', `Mark at most ${MOST_AT_ONCE} people at once.`);
    if (!records.every((r) => r && typeof r.id === 'string' && r.id.length <= 64 && isCedis(r.net))) {
        throw refuse(400, 'INVALID_RECORD', 'Say who was paid and how much.');
    }
    const results = [];
    for (const { id, net } of records) {
        try {
            results.push({ id, status: 'paid', record: await markOne(prisma, { businessProfileId, id, net, how, by }) });
        } catch (err) {
            if (!err.statusCode) throw err;
            results.push({ id, status: 'refused', code: err.code, message: err.message });
        }
    }
    return results;
}

/** Said by mistake: the payslip waits again and the books get the opposite entry. */
async function takeBackPaid(prisma, { businessProfileId, id }) {
    return prisma.$transaction(async (tx) => {
        const record = await held(tx, businessProfileId, id);
        const { paidByHand, ...breakdown } = plain(record.breakdown);
        if (record.status !== 'PROCESSED' || !paidByHand) throw refuse(409, 'NOT_PAID_BY_HAND', 'Only wages you marked as paid yourself can be taken back.');
        const written = await tx.businessLedgerEntry.findMany({
            where: { businessProfileId, sourceType: 'PAYROLL', sourceId: id }, orderBy: { createdAt: 'desc' },
        });
        const reversed = new Set(written.map((entry) => entry.reversalOfId).filter(Boolean));
        // None is left when it was already taken out of the books there.
        const standing = written.find((entry) => !entry.reversalOfId && !reversed.has(entry.id));
        if (standing) await new BusinessLedgerService(tx).reverseWithin(tx, { businessProfileId, entryId: standing.id, reason: 'Not paid after all' });
        return tx.payrollRecord.update({ where: { id }, data: { status: 'PENDING', paidAt: null, breakdown } });
    });
}

module.exports = { HOW, monthName, markPaidByHand, takeBackPaid };
