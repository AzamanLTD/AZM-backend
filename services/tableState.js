// services/tableState.js
// =============================================================================
// When a table is taken, when it is free, and when it needs cleaning.
//
//   TAKEN  a bill that is not over stands on it. A bill is over once it is paid
//          (PAID in cash or directly, CLOSED in Azaman) or called off
//          (CANCELLED). The same words are in the database's own rule, one bill
//          per table (index DineInTab_active_tab_per_table_key).
//   FREE   everything else. The next guests can sit down, scan or be seated the
//          moment the bill is paid; nobody has to clear anything first.
//   NEEDS CLEANING  a mark on the table itself (BusinessTable.needsCleaningAt),
//          set when its bill is paid or by staff, gone when staff clear it or
//          the next bill opens. It never touches a bill and keeps nobody out.
//
// Staff can free a table whose bill holds nothing. A bill with something still
// to pay is never ended from here: that is refused in plain words, and both the
// refusal and the freeing are written down with who asked.
// =============================================================================
'use strict';

const { Prisma } = require('@prisma/client');
const { audit } = require('../utils/audit');

/** A bill in one of these states is over. */
const TAB_OVER = Object.freeze(['CLOSED', 'PAID', 'CANCELLED']);
const isOver = (status) => TAB_OVER.includes(status);
/** Prisma's `status` filter for a bill that still holds its table. */
const notOver = () => ({ notIn: [...TAB_OVER] });

/** What a table can be set to by hand. All but OPEN and CLEANING say "guests sit here". */
const TABLE_STATUSES = Object.freeze(['OPEN', 'SEATED', 'ORDERED', 'EATING', 'BILLING', 'CLEANING']);

const fail = (httpStatus, code, message, extra = {}) => Object.assign(new Error(message), { httpStatus, code, ...extra });

// Unit adapters of the older services know no tables.
const hasTables = (tx) => typeof tx?.businessTable?.updateMany === 'function';

/** The bill of this table was just paid: it waits to be cleaned. In the payer's transaction. */
async function tableLeft(tx, tableId, now = new Date()) {
    if (tableId && hasTables(tx)) await tx.businessTable.updateMany({ where: { id: tableId }, data: { needsCleaningAt: now } });
}

/** Guests sit down at it. In the transaction that opens their bill. */
async function tableTaken(tx, tableId) {
    if (tableId && hasTables(tx)) await tx.businessTable.updateMany({ where: { id: tableId, needsCleaningAt: { not: null } }, data: { needsCleaningAt: null } });
}

/** What the table shows: its bill's state, else CLEANING, else OPEN. */
const shownStatus = (table, tab) => (tab ? tab.status : (table?.needsCleaningAt ? 'CLEANING' : 'OPEN'));

/** What is still to pay, in cedis: "45.00", "0.00", or null when a line has no cedi amount. */
function toPayGhs(tab) {
    let sum = new Prisma.Decimal(0);
    for (const line of tab.items) {
        if (tab.currency !== 'GHS' || line.lineTotalGhs == null) return null;
        sum = sum.plus(line.lineTotalGhs);
    }
    return sum.toFixed(2);
}

async function freeTable(tx, table, tab) {
    if (tab) {
        const toPay = toPayGhs(tab);
        if (toPay === null || Number(toPay) > 0) return { refused: { tabId: tab.id, amountGhs: toPay } };
        // Nothing was ever on it: called off, so no report counts it as a sale.
        await tx.dineInTab.updateMany({ where: { id: tab.id, status: notOver() }, data: { status: 'CANCELLED', closedAt: new Date() } });
    }
    if (table.needsCleaningAt) await tx.businessTable.update({ where: { id: table.id }, data: { needsCleaningAt: null } });
    return { status: 'OPEN', endedTabId: tab?.id || null };
}

/**
 * Staff set a table's state. Answers { tableId, status, needsCleaning }.
 *   OPEN      free it: takes the cleaning mark off, and ends a bill that is empty
 *   CLEANING  mark it; a bill on it stays as it is
 *   the rest  guests sit here: a table without a bill gets a walk-in's, one that
 *             takes dishes and cash like any other
 */
async function setTableStatus(prisma, { businessProfileId, tableId, status, actor = {} }) {
    if (!TABLE_STATUSES.includes(status)) throw fail(400, 'INVALID_STATUS', `Invalid status. Must be one of: ${TABLE_STATUSES.join(', ')}`);
    const outcome = await prisma.$transaction(async (tx) => {
        // One change at a time per table; joining and opening a bill take turns
        // on the same row or on the one-bill rule.
        await tx.$queryRawUnsafe('SELECT "id" FROM "BusinessTable" WHERE "id" = $1 FOR UPDATE', String(tableId || ''));
        const table = await tx.businessTable.findFirst({
            where: { id: String(tableId || ''), location: { businessProfileId } },
            select: { id: true, label: true, locationId: true, needsCleaningAt: true },
        });
        if (!table) throw fail(404, 'TABLE_NOT_FOUND', 'Table not found');
        const find = () => tx.dineInTab.findFirst({
            where: { tableId: table.id, status: notOver() },
            select: { id: true, status: true, currency: true, items: { select: { lineTotalGhs: true } } },
            orderBy: { openedAt: 'desc' },
        });
        let tab = await find();
        // A dish added at this moment holds the bill: wait, then look again.
        if (tab) {
            await tx.$queryRawUnsafe('SELECT "id" FROM "DineInTab" WHERE "id" = $1 FOR UPDATE', tab.id);
            tab = await find();
        }
        if (status === 'OPEN') return { table, tab, ...await freeTable(tx, table, tab) };
        if (status === 'CLEANING') {
            const needsCleaningAt = table.needsCleaningAt || new Date();
            await tx.businessTable.update({ where: { id: table.id }, data: { needsCleaningAt } });
            return { table, status: shownStatus({ needsCleaningAt }, tab), needsCleaning: true };
        }
        await tableTaken(tx, table.id);
        if (!tab) {
            await tx.dineInTab.createMany({
                data: [{
                    businessProfileId,
                    locationId: table.locationId,
                    tableId: table.id,
                    customerId: null,
                    guestLabel: (String(table.label || '').trim() || 'Walk-in').slice(0, 100),
                    currency: 'GHS',
                    status: 'OPEN',
                }],
                // Somebody opened one at the same moment: theirs is the bill.
                skipDuplicates: true,
            });
        } else if (!['OPEN', 'FINALIZED'].includes(tab.status)) {
            // An older bill with the table's state written over its own: it
            // could not take a dish or a payment. It can again.
            await tx.dineInTab.updateMany({ where: { id: tab.id, status: tab.status }, data: { status: 'OPEN' } });
        }
        return { table, status };
    });

    const { table, refused, endedTabId } = outcome;
    if (refused || endedTabId) {
        await audit(prisma, {
            actorId: actor.id ?? null,
            actorName: actor.name ?? null,
            action: refused ? 'TABLE_FREE_REFUSED' : 'TABLE_FREED',
            targetType: 'BUSINESS_TABLE',
            targetId: table.id,
            metadata: { businessProfileId, table: table.label, tabId: refused ? refused.tabId : endedTabId, ...(refused ? { toPayGhs: refused.amountGhs } : {}) },
            ipAddress: actor.ip ?? null,
        });
    }
    if (refused) {
        throw fail(409, 'BILL_NOT_PAID', refused.amountGhs === null
            ? 'The bill of this table is not paid yet. Take the payment first, or take the dishes off the bill.'
            : `The bill of this table still has GHS ${refused.amountGhs} to pay. Take the payment first, or take the dishes off the bill.`,
        { tabId: refused.tabId, amountGhs: refused.amountGhs });
    }
    return { tableId: table.id, status: outcome.status, needsCleaning: Boolean(outcome.needsCleaning) };
}

module.exports = { TAB_OVER, TABLE_STATUSES, isOver, notOver, tableLeft, tableTaken, shownStatus, setTableStatus };
