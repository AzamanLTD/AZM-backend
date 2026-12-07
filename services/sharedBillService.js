// services/sharedBillService.js
// =============================================================================
// SHARED BILLS AND "PAY FOR ME" (2026-12-07)
//
// One mechanism for a bill several Azaman users share, or that one of them
// asks a friend to pay:
//
//   • Friends at one restaurant table are on ONE tab: the host (the tab's
//     customer) and the guests who scanned the same table QR code
//     (DineInTabGuest). Every line records who ordered it (DineInTabItem.addedBy).
//   • Once the restaurant has finalized the tab, the host splits the bill:
//     WHOLE (the host pays it all), EVEN, BY_ITEM (each pays what they
//     ordered; lines staff added, or lines assigned to several people, are
//     split between them) or CUSTOM amounts that must add up to the bill.
//     Each part is a SharedBillShare.
//   • A share is paid once, in full, from a cedi wallet (User.nativeGhsBalance)
//     by its person, or by an Azaman friend they sent it to in chat (a
//     BILL_PAY_REQUEST card, SharedBillPayRequest). Either way the bill stays
//     in the host's name; the payment says who paid and for whom.
//   • The tab closes when the last share is paid.
//
// The subject today is a dine-in tab (subjectType DINE_IN_TAB). A hotel room
// bill or a business invoice plugs in as another subject: its own "who may
// see / split / pay", its total, and what happens when it is fully paid.
//
// MONEY. Cedis only, to the pesewa. Each payment, in one transaction:
//   payer   ghs:user:{payer}:liability    D amount
//   owner   ghs:user:{bizOwner}:liability C amount − fee
//   Azaman  revenue:fees:ghs              C fee (GlobalSettings.businessInvoiceFeePct
//                                           of the amount, HALF_UP to the pesewa,
//                                           paid by the business as on invoices)
// with User.nativeGhsBalance moved for both people in the same transaction (a
// compare-and-set on the payer, so the wallet can never go below zero), one
// BusinessLedgerEntry (INCOME, GHS) per payment for the business's books, and
// a TransactionHistory row for each side.
//
// SAFETY. Behind GlobalSettings.sharedBillsEnabled (off): every entry point
// refuses with SHARED_BILLS_DISABLED and writes nothing. Paying routes carry
// KYC, a second factor and the Idempotency-Key authority, whose claim is
// committed inside the payment transaction. Locks are always taken in the
// same order (the tab, then the bill, then the share), so a split and a
// payment can never deadlock; a share has at most one payment (unique index).
// =============================================================================
'use strict';

const crypto = require('crypto');
const { Prisma } = require('@prisma/client');
const ledger = require('./ledgerService');
const saleTax = require('./businessOS/saleTax');
const { commitOperation } = require('../middleware/idempotency');
const logger = require('../src/config/logger');

const SUBJECT_DINE_IN_TAB = 'DINE_IN_TAB';
const SPLIT_MODES = Object.freeze(['WHOLE', 'EVEN', 'BY_ITEM', 'CUSTOM']);
const GHS_AMOUNT_RE = /^\d{1,16}(\.\d{1,2})?$/;
const BUSINESS_PAYMENT_SOURCE = 'DINE_IN_SHARED_BILL';
const SETTLEMENT_CURRENCY = 'GHS_NATIVE';
const DEFAULT_FEE_PCT = '0.015';

const fail = (httpStatus, code, message, extra = {}) =>
    Object.assign(new Error(message), { httpStatus, code, ...extra });

const D = (v) => (v instanceof Prisma.Decimal ? v : new Prisma.Decimal(String(v ?? 0)));
const q2 = (d) => D(d).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
const money = (d) => q2(d).toFixed(2);
const toPesewas = (d) => BigInt(q2(d).times(100).toFixed(0));
const fromPesewas = (p) => new Prisma.Decimal(p.toString()).dividedBy(100);
const cedis = (d) => {
    const [whole, frac] = q2(d).toFixed(2).split('.');
    return `GH₵ ${whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',')}.${frac}`;
};

// ── The switch ───────────────────────────────────────────────────────────────

async function isEnabled(client) {
    // A client without the settings model (older unit adapters) has the
    // feature off.
    if (!client?.globalSettings || typeof client.globalSettings.findUnique !== 'function') return false;
    const settings = await client.globalSettings.findUnique({ where: { id: 1 }, select: { sharedBillsEnabled: true } });
    return settings?.sharedBillsEnabled === true;
}

async function assertEnabled(client) {
    if (!(await isEnabled(client))) {
        throw fail(403, 'SHARED_BILLS_DISABLED', 'Shared bills are not switched on yet.');
    }
}

// ── Splitting arithmetic (pesewas, BigInt, exact) ────────────────────────────

/** `total` pesewas in `n` parts that differ by at most one pesewa; the first get the extra. */
function splitEven(total, n) {
    const count = BigInt(n);
    const base = total / count;
    const rem = total % count;
    return Array.from({ length: n }, (_, i) => base + (BigInt(i) < rem ? 1n : 0n));
}

/**
 * `total` pesewas in proportion to `weights` (pesewas), exactly: each part is
 * rounded down and the pesewas left over go to the largest remainders (ties:
 * the earlier one). The parts always add up to `total`.
 */
function allocateProportional(total, weights) {
    const sum = weights.reduce((a, b) => a + b, 0n);
    if (sum === 0n) return splitEven(total, weights.length);
    const parts = weights.map((w) => (total * w) / sum);
    let left = total - parts.reduce((a, b) => a + b, 0n);
    const order = weights
        .map((w, i) => ({ i, rem: (total * w) % sum }))
        .sort((a, b) => (a.rem === b.rem ? a.i - b.i : (b.rem > a.rem ? 1 : -1)));
    for (let k = 0; left > 0n; k = (k + 1) % order.length) {
        parts[order[k].i] += 1n;
        left -= 1n;
    }
    return parts;
}

// ── The dine-in tab subject ──────────────────────────────────────────────────

const lockTab = async (tx, tabId) => {
    const rows = await tx.$queryRawUnsafe(
        'SELECT "id" FROM "DineInTab" WHERE "id" = $1 FOR UPDATE',
        String(tabId || ''),
    );
    if (!rows.length) throw fail(404, 'TAB_NOT_FOUND', 'Tab not found.');
    return tx.dineInTab.findUnique({
        where: { id: String(tabId) },
        include: { items: { orderBy: { addedAt: 'asc' } } },
    });
};

const lockBill = async (tx, billId) => {
    await tx.$queryRawUnsafe('SELECT "id" FROM "SharedBill" WHERE "id" = $1 FOR UPDATE', billId);
    return tx.sharedBill.findUnique({ where: { id: billId }, include: { shares: { orderBy: { createdAt: 'asc' } } } });
};

/** The host and the active guests, host first, guests in the order they joined. */
async function tabParticipants(client, tab) {
    const guests = await client.dineInTabGuest.findMany({
        where: { dineInTabId: tab.id, status: 'ACTIVE' },
        orderBy: [{ joinedAt: 'asc' }, { id: 'asc' }],
        select: { userId: true, joinedAt: true },
    });
    const people = [];
    if (tab.customerId != null) people.push({ userId: tab.customerId, role: 'HOST', joinedAt: tab.openedAt });
    for (const g of guests) {
        if (g.userId !== tab.customerId) people.push({ userId: g.userId, role: 'GUEST', joinedAt: g.joinedAt });
    }
    return people;
}

/** 'HOST', 'GUEST' or null. */
async function tabRoleOf(client, tab, userId) {
    if (!userId) return null;
    if (tab.customerId != null && tab.customerId === userId) return 'HOST';
    const guest = await client.dineInTabGuest.findUnique({
        where: { dineInTabId_userId: { dineInTabId: tab.id, userId } },
        select: { status: true },
    });
    return guest?.status === 'ACTIVE' ? 'GUEST' : null;
}

const lineGhs = (item) => {
    if (item.lineTotalGhs != null) return q2(item.lineTotalGhs);
    if (item.unitPriceGhs != null) return q2(D(item.unitPriceGhs).times(item.quantity ?? 0));
    return null;
};

/** Subtotal, tax (the business's default presets, as at the till) and total, in cedis. */
async function tabTotals(client, tab) {
    if (tab.currency !== 'GHS') {
        throw fail(409, 'BILL_NOT_IN_CEDIS', 'Only a bill in cedis can be shared or sent to a friend.');
    }
    const unpriced = tab.items.filter((item) => lineGhs(item) == null);
    if (unpriced.length) {
        throw fail(409, 'GHS_PRICE_UNAVAILABLE', `${unpriced.length} item(s) on this bill have no cedi price. Please ask a waiter.`);
    }
    const subtotal = tab.items.reduce((sum, item) => sum.plus(lineGhs(item)), new Prisma.Decimal(0));
    const tax = await saleTax.computeDefaultSaleTax(client, tab.businessProfileId, subtotal, 'GHS');
    const taxTotal = q2(tax.taxTotal);
    return { subtotal: q2(subtotal), taxTotal, total: q2(subtotal.plus(taxTotal)) };
}

const assertBillReady = (tab) => {
    if (tab.customerId == null) throw fail(409, 'WALK_IN_CASH_ONLY', 'This tab is paid in cash at the till.');
    if (tab.status === 'OPEN') throw fail(409, 'BILL_NOT_READY', 'The restaurant has not brought the bill yet. Ask for the bill first.');
    if (tab.status !== 'FINALIZED') throw fail(409, 'BILL_CLOSED', 'This bill is already settled.');
};

/**
 * The shares a split gives, before anything is written: [{ userId, amount (Decimal), breakdown }].
 * People whose part is zero get no share.
 */
function computeShares({ mode, tab, people, totals, amounts, assignments }) {
    const total = toPesewas(totals.total);
    const ids = people.map((p) => p.userId);
    const isParticipant = new Set(ids);
    const result = (parts, breakdowns = {}) => ids
        .map((userId, i) => ({ userId, pesewas: parts[i], breakdown: breakdowns[userId] || null }))
        .filter((s) => s.pesewas > 0n)
        .map((s) => ({ userId: s.userId, amount: fromPesewas(s.pesewas), breakdown: s.breakdown }));

    if (mode === 'WHOLE') return result(ids.map((id) => (id === tab.customerId ? total : 0n)));

    if (mode === 'EVEN') return result(splitEven(total, ids.length));

    if (mode === 'CUSTOM') {
        const list = Array.isArray(amounts)
            ? amounts
            : Object.entries(amounts || {}).map(([userId, amountGhs]) => ({ userId, amountGhs }));
        if (!list.length) throw fail(400, 'AMOUNTS_REQUIRED', 'Say how much each person pays.');
        const byUser = new Map();
        for (const entry of list) {
            const userId = Number(entry?.userId);
            const raw = typeof entry?.amountGhs === 'number' ? String(entry.amountGhs) : entry?.amountGhs;
            if (!Number.isInteger(userId) || !isParticipant.has(userId)) {
                throw fail(400, 'NOT_AT_TABLE', 'Everyone in a split must be at this table.');
            }
            if (byUser.has(userId)) throw fail(400, 'DUPLICATE_PERSON', 'Each person can appear once in a split.');
            if (typeof raw !== 'string' || !GHS_AMOUNT_RE.test(raw.trim())) {
                throw fail(400, 'INVALID_AMOUNT', 'Amounts are in cedis, with at most two decimals (for example 12.50).');
            }
            byUser.set(userId, toPesewas(raw.trim()));
        }
        const sum = [...byUser.values()].reduce((a, b) => a + b, 0n);
        if (sum !== total) {
            const diff = fromPesewas(total - sum);
            throw fail(422, 'AMOUNTS_DO_NOT_ADD_UP',
                `The amounts add up to ${cedis(fromPesewas(sum))}, but the bill is ${cedis(totals.total)}.`,
                { totalGhs: money(totals.total), sumGhs: money(fromPesewas(sum)), differenceGhs: money(diff) });
        }
        return result(ids.map((id) => byUser.get(id) || 0n));
    }

    if (mode === 'BY_ITEM') {
        const given = assignments && typeof assignments === 'object' ? assignments : {};
        const itemIds = new Set(tab.items.map((i) => i.id));
        for (const key of Object.keys(given)) {
            if (!itemIds.has(key)) throw fail(400, 'UNKNOWN_ITEM', 'An item in the split is not on this bill.');
        }
        const subtotals = new Map(ids.map((id) => [id, 0n]));
        const breakdowns = Object.fromEntries(ids.map((id) => [id, []]));
        for (const item of tab.items) {
            let owners;
            if (Object.prototype.hasOwnProperty.call(given, item.id)) {
                const raw = Array.isArray(given[item.id]) ? given[item.id] : [given[item.id]];
                owners = [...new Set(raw.map(Number))];
                if (!owners.length || owners.some((id) => !isParticipant.has(id))) {
                    throw fail(400, 'NOT_AT_TABLE', 'Each item must go to people at this table.');
                }
            } else if (isParticipant.has(item.addedBy)) {
                owners = [item.addedBy];
            } else {
                // Added by a waiter for the table: everyone shares it.
                owners = ids.slice();
            }
            const parts = splitEven(toPesewas(lineGhs(item)), owners.length);
            owners.forEach((userId, i) => {
                subtotals.set(userId, subtotals.get(userId) + parts[i]);
                if (parts[i] > 0n) {
                    breakdowns[userId].push({
                        itemId: item.id,
                        name: item.name,
                        quantity: item.quantity,
                        amountGhs: money(fromPesewas(parts[i])),
                        sharedWith: owners.length,
                    });
                }
            });
        }
        const weights = ids.map((id) => subtotals.get(id));
        const taxParts = allocateProportional(toPesewas(totals.taxTotal), weights);
        const parts = ids.map((id, i) => weights[i] + taxParts[i]);
        ids.forEach((id, i) => {
            if (taxParts[i] > 0n) breakdowns[id].push({ itemId: null, name: 'Tax', quantity: 1, amountGhs: money(fromPesewas(taxParts[i])), sharedWith: null });
        });
        return result(parts, breakdowns);
    }

    throw fail(400, 'INVALID_SPLIT_MODE', `Split mode must be one of ${SPLIT_MODES.join(', ')}.`);
}

// ── Chat cards ───────────────────────────────────────────────────────────────

/** Rewrite the status on BILL_PAY_REQUEST cards (inside the caller's transaction). */
async function setCardStatus(tx, messageIds, status, extra = {}) {
    const ids = [...new Set((messageIds || []).filter(Boolean))];
    for (const id of ids) {
        const msg = await tx.directMessage.findUnique({ where: { id }, select: { metadata: true } });
        if (!msg) continue;
        await tx.directMessage.update({
            where: { id },
            data: { metadata: { ...(msg.metadata || {}), status, ...extra } },
        });
    }
    return ids;
}

/** End every waiting request on the given shares; returns the cards to refresh. */
async function endPendingRequests(tx, { shareIds, billId, status, exceptRequestId = null }) {
    const where = { status: 'PENDING' };
    if (shareIds) where.shareId = { in: shareIds };
    if (billId) where.billId = billId;
    if (exceptRequestId) where.id = { not: exceptRequestId };
    const pending = await tx.sharedBillPayRequest.findMany({
        where,
        select: { id: true, messageId: true, requesterId: true, payerId: true, friendshipId: true },
    });
    if (!pending.length) return [];
    await tx.sharedBillPayRequest.updateMany({
        where: { id: { in: pending.map((r) => r.id) }, status: 'PENDING' },
        data: { status, respondedAt: new Date() },
    });
    await setCardStatus(tx, pending.map((r) => r.messageId), status);
    return pending.map((r) => ({ ...r, status }));
}

/**
 * A tab that people at the table have already paid part of cannot be paid
 * whole, closed or cancelled by another route: the rest is paid share by
 * share, and the money already paid must stay against an open bill. The
 * caller locks the tab row first (payShare locks it too), so a share payment
 * and the other route cannot both pass.
 */
async function assertNoSharedPayments(client, tabId) {
    if (!client || !client.sharedBill || typeof client.sharedBill.findUnique !== 'function') return;
    const bill = await client.sharedBill.findUnique({
        where: { subjectType_subjectId: { subjectType: SUBJECT_DINE_IN_TAB, subjectId: String(tabId) } },
        select: { paidGhs: true },
    });
    if (bill && D(bill.paidGhs).gt(0)) {
        throw fail(409, 'SHARED_BILL_PART_PAID',
            'Part of this bill has already been paid by people at the table. The rest is paid share by share.');
    }
}

/** Lock a tab row for the rest of the transaction (same lock payShare takes). */
async function lockTabRow(tx, tabId) {
    await tx.$queryRawUnsafe('SELECT "id" FROM "DineInTab" WHERE "id" = $1 FOR UPDATE', String(tabId || ''));
}

// ── Views ────────────────────────────────────────────────────────────────────

async function usersById(client, ids) {
    const unique = [...new Set(ids.filter((id) => Number.isInteger(id)))];
    if (!unique.length) return new Map();
    const rows = await client.user.findMany({
        where: { id: { in: unique } },
        select: { id: true, username: true, profilePictureUrl: true },
    });
    return new Map(rows.map((u) => [u.id, u]));
}

const personOf = (users, id) => {
    if (id == null) return null;
    const u = users.get(id);
    return { id, username: u?.username || null, profilePictureUrl: u?.profilePictureUrl || null };
};

function billView(bill, users, { payments = [], requests = [] } = {}) {
    if (!bill) return null;
    const paymentByShare = new Map(payments.map((p) => [p.shareId, p]));
    const total = D(bill.totalGhs);
    const paid = D(bill.paidGhs);
    return {
        id: bill.id,
        subjectType: bill.subjectType,
        subjectId: bill.subjectId,
        currency: 'GHS',
        splitMode: bill.splitMode,
        status: bill.status,
        owner: personOf(users, bill.ownerId),
        subtotalGhs: money(bill.subtotalGhs),
        taxTotalGhs: money(bill.taxTotalGhs),
        totalGhs: money(total),
        paidGhs: money(paid),
        remainingGhs: money(total.minus(paid)),
        locked: paid.gt(0),
        paidAt: bill.paidAt || null,
        shares: (bill.shares || []).map((s) => {
            const p = paymentByShare.get(s.id);
            const pending = requests.find((r) => r.shareId === s.id && r.status === 'PENDING');
            return {
                id: s.id,
                person: personOf(users, s.userId),
                amountGhs: money(s.amountGhs),
                status: s.status,
                breakdown: s.breakdown || null,
                paidBy: personOf(users, s.paidById),
                paidFor: s.status === 'PAID' ? personOf(users, s.userId) : null,
                paidByFriend: s.status === 'PAID' && s.paidById != null && s.paidById !== s.userId,
                paidAt: s.paidAt || null,
                paymentId: p?.id || null,
                receiptRef: p?.receiptRef || null,
                pendingRequest: pending ? {
                    id: pending.id,
                    payer: personOf(users, pending.payerId),
                    createdAt: pending.createdAt,
                } : null,
            };
        }),
    };
}

/**
 * Everything the table bill screen needs: who is at the table, every line and
 * who ordered it, the split (if any) with each share's status, and, before a
 * split exists, what each person would pay by item and evenly.
 */
async function getDineInBill(prisma, { tabId, viewerId }) {
    await assertEnabled(prisma);
    const tab = await prisma.dineInTab.findUnique({
        where: { id: String(tabId || '') },
        include: {
            items: { orderBy: { addedAt: 'asc' } },
            businessProfile: { select: { id: true, businessName: true, logoUrl: true, userId: true } },
            table: { select: { id: true, label: true } },
        },
    });
    if (!tab) throw fail(404, 'TAB_NOT_FOUND', 'Tab not found.');
    const role = await tabRoleOf(prisma, tab, viewerId);
    if (!role) throw fail(404, 'TAB_NOT_FOUND', 'Tab not found.');
    return buildDineInView(prisma, tab, { viewerId, role });
}

async function buildDineInView(client, tab, { viewerId = null, role = null } = {}) {
    const people = await tabParticipants(client, tab);
    const bill = await client.sharedBill.findUnique({
        where: { subjectType_subjectId: { subjectType: SUBJECT_DINE_IN_TAB, subjectId: tab.id } },
        include: { shares: { orderBy: { createdAt: 'asc' } } },
    });
    const payments = bill ? await client.sharedBillPayment.findMany({ where: { billId: bill.id }, orderBy: { createdAt: 'asc' } }) : [];
    const requests = bill ? await client.sharedBillPayRequest.findMany({ where: { billId: bill.id }, orderBy: { createdAt: 'desc' } }) : [];
    const removed = await client.dineInTabGuest.findMany({
        where: { dineInTabId: tab.id, status: { not: 'ACTIVE' } },
        select: { userId: true, status: true },
    });
    const users = await usersById(client, [
        ...people.map((p) => p.userId),
        ...tab.items.map((i) => i.addedBy),
        ...(bill ? [bill.ownerId, ...bill.shares.flatMap((s) => [s.userId, s.paidById])] : []),
        ...requests.map((r) => r.payerId),
        ...payments.flatMap((p) => [p.payerId, p.onBehalfOfId]),
    ]);
    // Lines ordered by someone who is (or was) at the table carry their name;
    // a waiter's lines are the table's.
    const customerIds = new Set([...people.map((p) => p.userId), ...removed.map((g) => g.userId)]);

    let totals = null;
    let totalsError = null;
    try {
        totals = tab.currency === 'GHS' ? await tabTotals(client, tab) : null;
    } catch (err) {
        totalsError = err.code || 'TOTALS_UNAVAILABLE';
    }
    let preview = null;
    if (totals && !bill && totals.total.gt(0)) {
        const perPerson = (mode) => computeShares({ mode, tab, people, totals })
            .map((s) => ({ userId: s.userId, amountGhs: money(s.amount) }));
        preview = { byItem: perPerson('BY_ITEM'), even: perPerson('EVEN') };
    }

    return {
        tabId: tab.id,
        status: tab.status,
        currency: tab.currency || null,
        business: tab.businessProfile
            ? { id: tab.businessProfile.id, businessName: tab.businessProfile.businessName, logoUrl: tab.businessProfile.logoUrl || null }
            : null,
        table: tab.table ? { id: tab.table.id, label: tab.table.label } : null,
        viewer: viewerId != null ? { id: viewerId, role } : null,
        people: people.map((p) => ({ ...personOf(users, p.userId), role: p.role, joinedAt: p.joinedAt })),
        leftOrRemoved: removed.map((g) => ({ ...personOf(users, g.userId), status: g.status })),
        items: tab.items.map((item) => ({
            id: item.id,
            name: item.name,
            quantity: item.quantity,
            unitPriceGhs: item.unitPriceGhs != null ? money(item.unitPriceGhs) : null,
            lineTotalGhs: lineGhs(item) != null ? money(lineGhs(item)) : null,
            orderedBy: customerIds.has(item.addedBy) ? personOf(users, item.addedBy) : null,
            addedByStaff: !customerIds.has(item.addedBy),
            addedAt: item.addedAt,
        })),
        totals: totals
            ? { subtotalGhs: money(totals.subtotal), taxTotalGhs: money(totals.taxTotal), totalGhs: money(totals.total) }
            : null,
        totalsError,
        bill: billView(bill, users, { payments, requests }),
        preview,
        payments: payments.map((p) => paymentView(p, users)),
    };
}

function paymentView(p, users) {
    return {
        id: p.id,
        receiptRef: p.receiptRef,
        shareId: p.shareId,
        amountGhs: money(p.amountGhs),
        paidBy: personOf(users, p.payerId),
        paidFor: personOf(users, p.onBehalfOfId),
        onBehalf: p.payerId !== p.onBehalfOfId,
        payRequestId: p.payRequestId || null,
        createdAt: p.createdAt,
    };
}

// ── Split ────────────────────────────────────────────────────────────────────

async function ensureBill(tx, tab, totals) {
    const existing = await tx.sharedBill.findUnique({
        where: { subjectType_subjectId: { subjectType: SUBJECT_DINE_IN_TAB, subjectId: tab.id } },
        select: { id: true },
    });
    if (existing) return lockBill(tx, existing.id);
    const t = totals || await tabTotals(tx, tab);
    if (!t.total.gt(0)) throw fail(409, 'EMPTY_BILL', 'There is nothing on this bill to pay.');
    const bill = await tx.sharedBill.create({
        data: {
            subjectType: SUBJECT_DINE_IN_TAB,
            subjectId: tab.id,
            businessProfileId: tab.businessProfileId,
            ownerId: tab.customerId,
            subtotalGhs: t.subtotal,
            taxTotalGhs: t.taxTotal,
            totalGhs: t.total,
            splitMode: 'WHOLE',
            shares: { create: [{ userId: tab.customerId, amountGhs: t.total }] },
        },
    });
    return lockBill(tx, bill.id);
}

/**
 * PUT /api/shared-bills/dine-in/:tabId/split — the host splits the bill.
 * Allowed until the first payment; changing it cancels cards sent to friends
 * for the old shares.
 */
async function setDineInSplit(prisma, { tabId, userId, mode, amounts, assignments }) {
    await assertEnabled(prisma);
    const splitMode = String(mode || '').toUpperCase();
    if (!SPLIT_MODES.includes(splitMode)) {
        throw fail(400, 'INVALID_SPLIT_MODE', `Split mode must be one of ${SPLIT_MODES.join(', ')}.`);
    }
    const outcome = await prisma.$transaction(async (tx) => {
        await assertEnabled(tx);
        const tab = await lockTab(tx, tabId);
        const role = await tabRoleOf(tx, tab, userId);
        if (!role) throw fail(404, 'TAB_NOT_FOUND', 'Tab not found.');
        if (role !== 'HOST') throw fail(403, 'HOST_ONLY', 'Only the person whose name the bill is in can split it.');
        assertBillReady(tab);
        const people = await tabParticipants(tx, tab);
        const totals = await tabTotals(tx, tab);
        if (!totals.total.gt(0)) throw fail(409, 'EMPTY_BILL', 'There is nothing on this bill to pay.');
        const existingRow = await tx.sharedBill.findUnique({
            where: { subjectType_subjectId: { subjectType: SUBJECT_DINE_IN_TAB, subjectId: tab.id } },
            select: { id: true },
        });
        let bill = existingRow ? await lockBill(tx, existingRow.id) : null;
        if (bill && (D(bill.paidGhs).gt(0) || bill.status !== 'OPEN')) {
            throw fail(409, 'SPLIT_LOCKED', 'Someone has already paid, so the split can no longer change.');
        }
        // The bill keeps the total it was first given (the tab is finalized,
        // so its lines cannot change; a tax preset edited since does not
        // move a bill people are already looking at).
        const billTotals = bill
            ? { subtotal: D(bill.subtotalGhs), taxTotal: D(bill.taxTotalGhs), total: D(bill.totalGhs) }
            : totals;
        const shares = computeShares({ mode: splitMode, tab, people, totals: billTotals, amounts, assignments });

        let cancelled = [];
        if (!bill) {
            const created = await tx.sharedBill.create({
                data: {
                    subjectType: SUBJECT_DINE_IN_TAB,
                    subjectId: tab.id,
                    businessProfileId: tab.businessProfileId,
                    ownerId: tab.customerId,
                    subtotalGhs: billTotals.subtotal,
                    taxTotalGhs: billTotals.taxTotal,
                    totalGhs: billTotals.total,
                    splitMode,
                },
            });
            bill = { ...created, shares: [] };
        } else {
            cancelled = await endPendingRequests(tx, { billId: bill.id, status: 'CANCELLED' });
            await tx.sharedBill.update({ where: { id: bill.id }, data: { splitMode } });
        }
        const keep = new Set(shares.map((s) => s.userId));
        const drop = bill.shares.filter((s) => !keep.has(s.userId)).map((s) => s.id);
        if (drop.length) await tx.sharedBillShare.deleteMany({ where: { id: { in: drop }, status: 'UNPAID' } });
        for (const s of shares) {
            await tx.sharedBillShare.upsert({
                where: { billId_userId: { billId: bill.id, userId: s.userId } },
                update: { amountGhs: s.amount, breakdown: s.breakdown ?? Prisma.DbNull },
                create: { billId: bill.id, userId: s.userId, amountGhs: s.amount, breakdown: s.breakdown ?? Prisma.DbNull },
            });
        }
        const full = await tx.dineInTab.findUnique({
            where: { id: tab.id },
            include: {
                items: { orderBy: { addedAt: 'asc' } },
                businessProfile: { select: { id: true, businessName: true, logoUrl: true, userId: true } },
                table: { select: { id: true, label: true } },
            },
        });
        return { view: await buildDineInView(tx, full, { viewerId: userId, role }), people, cancelled };
    });
    return outcome;
}

// ── Pay ──────────────────────────────────────────────────────────────────────

const receiptRefFor = () => `SB-${crypto.randomBytes(5).toString('hex').toUpperCase()}`;

async function feePct(tx) {
    const settings = await tx.globalSettings.findUnique({ where: { id: 1 }, select: { businessInvoiceFeePct: true } });
    const pct = D(settings?.businessInvoiceFeePct ?? DEFAULT_FEE_PCT);
    if (pct.isNegative() || pct.gt(1)) throw fail(500, 'FEE_MISCONFIGURED', 'The payment fee is not set correctly.');
    return pct;
}

async function areFriends(tx, a, b) {
    const friendship = await tx.friendship.findFirst({
        where: {
            status: 'ACCEPTED',
            OR: [{ requesterId: a, addresseeId: b }, { requesterId: b, addresseeId: a }],
        },
        select: { id: true },
    });
    return friendship;
}

/**
 * Pay one share in full from the payer's cedi wallet. Either the share is the
 * payer's own, or `payRequestId` is a waiting request that its owner sent to
 * this payer. Returns { replay, response, notify } — `notify` is what to tell
 * people once the transaction has committed.
 */
async function payShare(prisma, { shareId, tabId = null, payerId, payRequestId = null, financialOperation = null }) {
    await assertEnabled(prisma);
    if (!Number.isInteger(payerId) || payerId <= 0) throw fail(401, 'AUTH_REQUIRED', 'Please sign in again.');
    const shareHead = await prisma.sharedBillShare.findUnique({
        where: { id: String(shareId || '') },
        select: { id: true, billId: true, bill: { select: { subjectType: true, subjectId: true } } },
    });
    if (!shareHead) throw fail(404, 'SHARE_NOT_FOUND', 'This part of the bill was not found.');
    if (shareHead.bill.subjectType !== SUBJECT_DINE_IN_TAB) throw fail(409, 'UNSUPPORTED_BILL', 'This kind of bill cannot be paid here yet.');
    if (tabId && shareHead.bill.subjectId !== tabId) throw fail(404, 'SHARE_NOT_FOUND', 'This part of the bill was not found.');

    return prisma.$transaction(async (tx) => {
        await assertEnabled(tx);
        // Lock order: the tab, then the bill, then (by reading it under the
        // bill's lock) the share.
        const tab = await lockTab(tx, shareHead.bill.subjectId);
        const bill = await lockBill(tx, shareHead.billId);
        const share = bill.shares.find((s) => s.id === shareHead.id);
        if (!share) throw fail(404, 'SHARE_NOT_FOUND', 'This part of the bill was not found.');

        if (share.status === 'PAID') {
            const prior = await tx.sharedBillPayment.findUnique({ where: { shareId: share.id } });
            if (prior && prior.payerId === payerId && (payRequestId == null || prior.payRequestId === payRequestId)) {
                const response = await paymentResponse(tx, prior.id, { alreadyPaid: true });
                return { replay: true, response, notify: null };
            }
            throw fail(409, 'SHARE_ALREADY_PAID', 'This part of the bill has already been paid.');
        }

        let request = null;
        if (payRequestId) {
            request = await tx.sharedBillPayRequest.findUnique({ where: { id: payRequestId } });
            if (!request || request.shareId !== share.id || request.payerId !== payerId) {
                throw fail(404, 'REQUEST_NOT_FOUND', 'This request was not found.');
            }
            if (request.status !== 'PENDING') {
                throw fail(409, 'REQUEST_NOT_PENDING', `This request is ${request.status.toLowerCase()}.`, { requestStatus: request.status });
            }
            if (!(await areFriends(tx, request.requesterId, payerId))) {
                throw fail(403, 'NOT_FRIENDS', 'You can only pay for a friend on Azaman.');
            }
        } else if (share.userId !== payerId) {
            throw fail(403, 'NOT_YOUR_SHARE', 'This part of the bill is someone else\'s. They can send it to you in chat.');
        }

        if (tab.status !== 'FINALIZED') {
            throw fail(409, tab.status === 'OPEN' ? 'BILL_NOT_READY' : 'BILL_CLOSED',
                tab.status === 'OPEN' ? 'The bill is not ready yet.' : 'This bill is already settled.');
        }
        const business = await tx.businessProfile.findUnique({
            where: { id: bill.businessProfileId },
            select: { id: true, userId: true, businessName: true, isSuspended: true },
        });
        if (!business) throw fail(404, 'BUSINESS_NOT_FOUND', 'The restaurant was not found.');
        if (business.userId === payerId) throw fail(403, 'OWN_BUSINESS', 'You cannot pay your own restaurant from your wallet.');

        const amount = q2(share.amountGhs);
        const remaining = D(bill.totalGhs).minus(D(bill.paidGhs));
        if (amount.gt(remaining)) throw fail(409, 'BILL_STATE_CONFLICT', 'This bill changed. Please reload it.');
        const fee = q2(amount.times(await feePct(tx)));
        const businessReceives = amount.minus(fee);

        const debited = await tx.user.updateMany({
            where: { id: payerId, nativeGhsBalance: { gte: amount } },
            data: { nativeGhsBalance: { decrement: amount } },
        });
        if (debited.count !== 1) {
            throw fail(402, 'INSUFFICIENT_FUNDS', `You need ${cedis(amount)} in your cedi wallet to pay this.`);
        }
        if (businessReceives.gt(0)) {
            await tx.user.update({ where: { id: business.userId }, data: { nativeGhsBalance: { increment: businessReceives } } });
        }

        const paymentId = crypto.randomUUID();
        const ledgerKey = `ledger:shared-bill:pay:${share.id}`;
        const lines = [{ account: `ghs:user:${payerId}:liability`, debit: amount.toFixed(2) }];
        if (businessReceives.gt(0)) lines.push({ account: `ghs:user:${business.userId}:liability`, credit: businessReceives.toFixed(2) });
        if (fee.gt(0)) lines.push({ account: 'revenue:fees:ghs', credit: fee.toFixed(2) });
        await ledger.post(tx, {
            idempotencyKey: ledgerKey,
            entryType: 'BUSINESS_PAYMENT',
            description: share.userId === payerId
                ? 'Shared bill share paid in cedis — liability moved payer→business, fee realized'
                : 'Shared bill share paid by a friend in cedis — liability moved payer→business, fee realized',
            userId: payerId,
            relatedEntity: 'sharedBillPayment',
            relatedEntityId: paymentId,
            metadata: {
                billId: bill.id, shareId: share.id, subjectType: bill.subjectType, subjectId: bill.subjectId,
                onBehalfOfId: share.userId, feeGhs: fee.toFixed(2), asset: 'GHS',
            },
            lines,
        });

        const payment = await tx.sharedBillPayment.create({
            data: {
                id: paymentId,
                billId: bill.id,
                shareId: share.id,
                payerId,
                onBehalfOfId: share.userId,
                amountGhs: amount,
                feeGhs: fee,
                businessReceivesGhs: businessReceives,
                payRequestId: request ? request.id : null,
                receiptRef: receiptRefFor(),
                ledgerKey,
            },
        });
        const now = new Date();
        const claimed = await tx.sharedBillShare.updateMany({
            where: { id: share.id, status: 'UNPAID' },
            data: { status: 'PAID', paidById: payerId, paidAt: now },
        });
        if (claimed.count !== 1) throw fail(409, 'SHARE_ALREADY_PAID', 'This part of the bill has already been paid.');

        const paidGhs = D(bill.paidGhs).plus(amount);
        const fullyPaid = paidGhs.eq(D(bill.totalGhs));
        await tx.sharedBill.update({
            where: { id: bill.id },
            data: { paidGhs, ...(fullyPaid ? { status: 'PAID', paidAt: now } : {}) },
        });

        const cards = [];
        if (request) {
            await tx.sharedBillPayRequest.update({ where: { id: request.id }, data: { status: 'PAID', respondedAt: now } });
            await setCardStatus(tx, [request.messageId], 'PAID', { paymentId, paidAt: now.toISOString() });
            cards.push({ ...request, status: 'PAID' });
        }
        // Any other card out for this share can no longer be paid.
        cards.push(...await endPendingRequests(tx, { shareIds: [share.id], status: 'EXPIRED', exceptRequestId: request?.id || null }));
        if (fullyPaid) {
            // Nobody can pay anything else on a settled bill.
            cards.push(...await endPendingRequests(tx, { billId: bill.id, status: 'EXPIRED' }));
            const paymentCount = await tx.sharedBillPayment.count({ where: { billId: bill.id } });
            const closed = await tx.dineInTab.updateMany({
                where: { id: tab.id, status: 'FINALIZED' },
                data: {
                    status: 'CLOSED',
                    closedAt: now,
                    subtotalGhs: D(bill.subtotalGhs),
                    taxTotalGhs: D(bill.taxTotalGhs),
                    tipGhs: new Prisma.Decimal(0),
                    grandTotalGhs: D(bill.totalGhs),
                    paymentMethod: paymentCount > 1 ? 'SPLIT' : 'AZAMAN_BALANCE',
                },
            });
            if (closed.count !== 1) throw fail(409, 'BILL_STATE_CONFLICT', 'This bill changed. Please reload it.');
        }

        // The business's books: one bill, one income line per payment.
        await tx.businessLedgerEntry.create({
            data: {
                businessProfileId: business.id,
                type: 'INCOME',
                category: 'DINE_IN',
                description: (share.userId === payerId
                    ? `Dine-in bill share (${tab.id.substring(0, 8)})`
                    : `Dine-in bill share paid by a friend (${tab.id.substring(0, 8)})`).slice(0, 500),
                currency: 'GHS',
                amount: null,
                amountGhs: amount,
                sourceType: BUSINESS_PAYMENT_SOURCE,
                sourceId: payment.id,
                metadata: {
                    tabId: tab.id,
                    billId: bill.id,
                    shareId: share.id,
                    receiptRef: payment.receiptRef,
                    payerId,
                    onBehalfOfId: share.userId,
                    billOwnerId: bill.ownerId,
                    feeGhs: fee.toFixed(2),
                    businessReceivesGhs: businessReceives.toFixed(2),
                    paymentMethod: 'AZAMAN_BALANCE',
                    billSettled: fullyPaid,
                },
            },
        });
        const historyMeta = {
            kind: 'SHARED_BILL', asset: 'GHS', settlementCurrency: SETTLEMENT_CURRENCY,
            billId: bill.id, shareId: share.id, paymentId: payment.id, receiptRef: payment.receiptRef,
            tabId: tab.id, businessName: business.businessName, payerId, onBehalfOfId: share.userId,
        };
        await tx.transactionHistory.create({
            data: {
                userId: payerId,
                type: 'BUSINESS_INVOICE_PAYMENT',
                amountUsdc: new Prisma.Decimal(0),
                feeUsdc: new Prisma.Decimal(0),
                amountGhs: amount,
                settlementCurrency: SETTLEMENT_CURRENCY,
                txHash: `SB_PAY_${payment.id}_PAYER`,
                status: 'COMPLETED',
                metadata: { ...historyMeta, direction: 'DEBIT' },
            },
        });
        await tx.transactionHistory.create({
            data: {
                userId: business.userId,
                type: 'BUSINESS_INVOICE_RECEIPT',
                amountUsdc: new Prisma.Decimal(0),
                feeUsdc: new Prisma.Decimal(0),
                amountGhs: businessReceives,
                settlementCurrency: SETTLEMENT_CURRENCY,
                txHash: `SB_PAY_${payment.id}_PAYEE`,
                status: 'COMPLETED',
                metadata: { ...historyMeta, direction: 'CREDIT', feeGhs: fee.toFixed(2) },
            },
        });

        const response = await paymentResponse(tx, payment.id, { alreadyPaid: false });
        await commitOperation(tx, financialOperation, 200, response);
        const participants = await tabParticipants(tx, tab);
        return {
            replay: false,
            response,
            notify: {
                tabId: tab.id,
                businessProfileId: business.id,
                businessName: business.businessName,
                billOwnerId: bill.ownerId,
                shareOwnerId: share.userId,
                payerId,
                amount: money(amount),
                fullyPaid,
                billTotal: money(bill.totalGhs),
                participantIds: participants.map((p) => p.userId),
                cards,
                paymentId: payment.id,
            },
        };
    });
}

/**
 * POST /api/shared-bills/dine-in/:tabId/pay { shareId? } — pay my part of the
 * bill. Without a split, the host's part is the whole bill (it is created on
 * the spot, split WHOLE).
 */
async function payMyShare(prisma, { tabId, payerId, shareId = null, financialOperation = null }) {
    await assertEnabled(prisma);
    if (shareId) return payShare(prisma, { shareId, tabId, payerId, financialOperation });
    const mine = await prisma.$transaction(async (tx) => {
        await assertEnabled(tx);
        const tab = await lockTab(tx, tabId);
        const role = await tabRoleOf(tx, tab, payerId);
        if (!role) throw fail(404, 'TAB_NOT_FOUND', 'Tab not found.');
        if (tab.status !== 'FINALIZED') {
            // A settled bill: let payShare answer (replay or BILL_CLOSED).
            const row = await tx.sharedBill.findUnique({
                where: { subjectType_subjectId: { subjectType: SUBJECT_DINE_IN_TAB, subjectId: tab.id } },
                include: { shares: true },
            });
            const share = row?.shares.find((s) => s.userId === payerId);
            if (share) return share.id;
            assertBillReady(tab);
        }
        let bill;
        if (role === 'HOST') {
            bill = await ensureBill(tx, tab);
        } else {
            const row = await tx.sharedBill.findUnique({
                where: { subjectType_subjectId: { subjectType: SUBJECT_DINE_IN_TAB, subjectId: tab.id } },
                include: { shares: true },
            });
            if (!row) throw fail(409, 'NO_SHARE', 'The bill has not been split yet. Ask the host to split it.');
            bill = row;
        }
        const share = bill.shares.find((s) => s.userId === payerId);
        if (!share) throw fail(409, 'NO_SHARE', 'You have no part of this bill to pay.');
        return share.id;
    });
    return payShare(prisma, { shareId: mine, tabId, payerId, financialOperation });
}

async function paymentResponse(client, paymentId, { alreadyPaid }) {
    const receipt = await receiptFor(client, paymentId);
    return { success: true, alreadyPaid, receipt };
}

/** A receipt both the payer and the person paid for can read. */
async function receiptFor(client, paymentId) {
    const p = await client.sharedBillPayment.findUnique({
        where: { id: paymentId },
        include: { bill: true, share: { select: { breakdown: true, amountGhs: true } } },
    });
    if (!p) return null;
    const tab = p.bill.subjectType === SUBJECT_DINE_IN_TAB
        ? await client.dineInTab.findUnique({
            where: { id: p.bill.subjectId },
            select: { id: true, status: true, table: { select: { label: true } } },
        })
        : null;
    const business = await client.businessProfile.findUnique({
        where: { id: p.bill.businessProfileId },
        select: { id: true, businessName: true, logoUrl: true },
    });
    const users = await usersById(client, [p.payerId, p.onBehalfOfId, p.bill.ownerId]);
    const total = D(p.bill.totalGhs);
    const paid = D(p.bill.paidGhs);
    return {
        paymentId: p.id,
        receiptRef: p.receiptRef,
        currency: 'GHS',
        amountGhs: money(p.amountGhs),
        paidAt: p.createdAt,
        paidBy: personOf(users, p.payerId),
        paidFor: personOf(users, p.onBehalfOfId),
        onBehalf: p.payerId !== p.onBehalfOfId,
        billOwner: personOf(users, p.bill.ownerId),
        business: business ? { id: business.id, businessName: business.businessName, logoUrl: business.logoUrl || null } : null,
        subject: { type: p.bill.subjectType, id: p.bill.subjectId, tableLabel: tab?.table?.label || null },
        breakdown: p.share?.breakdown || null,
        bill: {
            id: p.bill.id,
            totalGhs: money(total),
            paidGhs: money(paid),
            remainingGhs: money(total.minus(paid)),
            status: p.bill.status,
        },
    };
}

async function getReceipt(prisma, { paymentId, userId }) {
    await assertEnabled(prisma);
    const p = await prisma.sharedBillPayment.findUnique({
        where: { id: String(paymentId || '') },
        select: { id: true, payerId: true, onBehalfOfId: true, bill: { select: { ownerId: true } } },
    });
    if (!p || ![p.payerId, p.onBehalfOfId, p.bill.ownerId].includes(userId)) {
        throw fail(404, 'RECEIPT_NOT_FOUND', 'Receipt not found.');
    }
    return receiptFor(prisma, p.id);
}

// ── Pay for me ───────────────────────────────────────────────────────────────

/**
 * Send my share (the whole bill when it is not split) to a friend in chat.
 * POST /api/shared-bills/dine-in/:tabId/ask-friend { friendUserId, shareId? }
 */
async function askFriend(prisma, { tabId, requesterId, friendUserId, shareId = null }) {
    await assertEnabled(prisma);
    const friendId = Number(friendUserId);
    if (!Number.isInteger(friendId) || friendId <= 0) throw fail(400, 'FRIEND_REQUIRED', 'Choose a friend to send it to.');
    if (friendId === requesterId) throw fail(400, 'CANNOT_ASK_SELF', 'Choose a friend other than yourself.');

    return prisma.$transaction(async (tx) => {
        await assertEnabled(tx);
        const tab = await lockTab(tx, tabId);
        const role = await tabRoleOf(tx, tab, requesterId);
        if (!role) throw fail(404, 'TAB_NOT_FOUND', 'Tab not found.');
        assertBillReady(tab);

        let bill;
        if (role === 'HOST') {
            bill = await ensureBill(tx, tab);
        } else {
            const row = await tx.sharedBill.findUnique({
                where: { subjectType_subjectId: { subjectType: SUBJECT_DINE_IN_TAB, subjectId: tab.id } },
                select: { id: true },
            });
            if (!row) throw fail(409, 'NO_SHARE', 'The bill has not been split yet, so you have no part to send.');
            bill = await lockBill(tx, row.id);
        }
        const share = shareId
            ? bill.shares.find((s) => s.id === shareId)
            : bill.shares.find((s) => s.userId === requesterId);
        if (!share) throw fail(409, 'NO_SHARE', 'You have no part of this bill to send.');
        if (share.userId !== requesterId) throw fail(403, 'NOT_YOUR_SHARE', 'You can only send your own part of the bill.');
        if (share.status !== 'UNPAID') throw fail(409, 'SHARE_ALREADY_PAID', 'This part of the bill has already been paid.');

        const friendship = await areFriends(tx, requesterId, friendId);
        if (!friendship) throw fail(403, 'NOT_FRIENDS', 'You can only send a bill to a friend on Azaman.');
        const business = await tx.businessProfile.findUnique({
            where: { id: bill.businessProfileId },
            select: { id: true, userId: true, businessName: true, logoUrl: true },
        });
        if (business.userId === friendId) throw fail(409, 'FRIEND_OWNS_BUSINESS', 'This friend owns the restaurant and cannot pay it from their wallet.');

        // One card out per share: a new friend replaces the old card.
        const replaced = await endPendingRequests(tx, { shareIds: [share.id], status: 'CANCELLED' });

        const requester = await tx.user.findUnique({ where: { id: requesterId }, select: { id: true, username: true, profilePictureUrl: true } });
        const table = tab.tableId ? await tx.businessTable.findUnique({ where: { id: tab.tableId }, select: { label: true } }) : null;
        const wholeBill = bill.shares.length === 1 && share.userId === bill.ownerId;
        const amountText = cedis(share.amountGhs);
        const content = wholeBill
            ? `${requester.username} asked you to pay their bill at ${business.businessName} — ${amountText}`
            : `${requester.username} asked you to pay their part of the bill at ${business.businessName} — ${amountText}`;
        const requestId = crypto.randomUUID();
        const message = await tx.directMessage.create({
            data: {
                friendshipId: friendship.id,
                senderId: requesterId,
                receiverId: friendId,
                content,
                messageType: 'BILL_PAY_REQUEST',
                metadata: {
                    kind: 'SHARED_BILL_PAY_REQUEST',
                    payRequestId: requestId,
                    billId: bill.id,
                    shareId: share.id,
                    subjectType: bill.subjectType,
                    subjectId: bill.subjectId,
                    amountGhs: money(share.amountGhs),
                    currency: 'GHS',
                    businessName: business.businessName,
                    businessLogoUrl: business.logoUrl || null,
                    tableLabel: table?.label || null,
                    requesterId,
                    requesterName: requester.username,
                    wholeBill,
                    status: 'PENDING',
                },
            },
            include: { sender: { select: { id: true, username: true, profilePictureUrl: true } } },
        });
        const request = await tx.sharedBillPayRequest.create({
            data: {
                id: requestId,
                billId: bill.id,
                shareId: share.id,
                requesterId,
                payerId: friendId,
                friendshipId: friendship.id,
                messageId: message.id,
                amountGhs: q2(share.amountGhs),
            },
        });
        await tx.friendship.update({ where: { id: friendship.id }, data: { updatedAt: new Date() } });
        return {
            request: requestView(request, await usersById(tx, [requesterId, friendId])),
            message,
            replaced,
            notify: { friendId, requesterName: requester.username, businessName: business.businessName, amountText, friendshipId: friendship.id, wholeBill },
        };
    });
}

function requestView(r, users) {
    return {
        id: r.id,
        billId: r.billId,
        shareId: r.shareId,
        status: r.status,
        amountGhs: money(r.amountGhs),
        requester: personOf(users, r.requesterId),
        payer: personOf(users, r.payerId),
        friendshipId: r.friendshipId,
        messageId: r.messageId || null,
        createdAt: r.createdAt,
        respondedAt: r.respondedAt || null,
    };
}

/** The live state of a chat card, for the requester or the friend. */
async function getRequest(prisma, { requestId, userId }) {
    await assertEnabled(prisma);
    const r = await prisma.sharedBillPayRequest.findUnique({ where: { id: String(requestId || '') } });
    if (!r || (r.requesterId !== userId && r.payerId !== userId)) throw fail(404, 'REQUEST_NOT_FOUND', 'This request was not found.');
    const bill = await prisma.sharedBill.findUnique({ where: { id: r.billId } });
    const share = await prisma.sharedBillShare.findUnique({ where: { id: r.shareId } });
    const business = await prisma.businessProfile.findUnique({ where: { id: bill.businessProfileId }, select: { id: true, businessName: true, logoUrl: true } });
    const tab = bill.subjectType === SUBJECT_DINE_IN_TAB
        ? await prisma.dineInTab.findUnique({ where: { id: bill.subjectId }, select: { status: true, table: { select: { label: true } } } })
        : null;
    const payment = await prisma.sharedBillPayment.findUnique({ where: { shareId: r.shareId } });
    const users = await usersById(prisma, [r.requesterId, r.payerId, payment?.payerId]);
    const total = D(bill.totalGhs);
    const paid = D(bill.paidGhs);
    return {
        ...requestView(r, users),
        wholeBill: bill.splitMode === 'WHOLE' && share?.userId === bill.ownerId,
        canPay: r.status === 'PENDING' && r.payerId === userId,
        business: { id: business.id, businessName: business.businessName, logoUrl: business.logoUrl || null },
        tableLabel: tab?.table?.label || null,
        share: share ? { id: share.id, amountGhs: money(share.amountGhs), status: share.status, breakdown: share.breakdown || null } : null,
        bill: { id: bill.id, totalGhs: money(total), paidGhs: money(paid), remainingGhs: money(total.minus(paid)), status: bill.status },
        payment: payment ? paymentView(payment, users) : null,
    };
}

async function respondToRequest(prisma, { requestId, userId, action }) {
    await assertEnabled(prisma);
    const status = action === 'decline' ? 'DECLINED' : 'CANCELLED';
    return prisma.$transaction(async (tx) => {
        const r = await tx.sharedBillPayRequest.findUnique({ where: { id: String(requestId || '') } });
        const allowed = r && (action === 'decline' ? r.payerId === userId : r.requesterId === userId);
        if (!allowed) throw fail(404, 'REQUEST_NOT_FOUND', 'This request was not found.');
        if (r.status === status) return { request: requestView(r, await usersById(tx, [r.requesterId, r.payerId])), changed: false };
        if (r.status !== 'PENDING') {
            throw fail(409, 'REQUEST_NOT_PENDING', `This request is ${r.status.toLowerCase()}.`, { requestStatus: r.status });
        }
        const done = await tx.sharedBillPayRequest.updateMany({ where: { id: r.id, status: 'PENDING' }, data: { status, respondedAt: new Date() } });
        if (done.count !== 1) throw fail(409, 'REQUEST_NOT_PENDING', 'This request just changed. Please reload it.');
        await setCardStatus(tx, [r.messageId], status);
        const updated = await tx.sharedBillPayRequest.findUnique({ where: { id: r.id } });
        const users = await usersById(tx, [r.requesterId, r.payerId]);
        return { request: requestView(updated, users), changed: true };
    });
}

// ── Guests ───────────────────────────────────────────────────────────────────

/**
 * The host removes a guest, or a guest leaves. Not once anyone has paid: the
 * people on a bill cannot change after money has moved. A split made before is
 * undone (its shares named the person) and cards out for it are cancelled.
 * The guest's lines stay on the tab; a by-item split then shares them.
 */
async function removeGuest(prisma, { tabId, actorId, guestUserId }) {
    await assertEnabled(prisma);
    const guestId = Number(guestUserId);
    if (!Number.isInteger(guestId)) throw fail(400, 'GUEST_REQUIRED', 'Say who to remove.');
    return prisma.$transaction(async (tx) => {
        const tab = await lockTab(tx, tabId);
        const role = await tabRoleOf(tx, tab, actorId);
        if (!role) throw fail(404, 'TAB_NOT_FOUND', 'Tab not found.');
        const self = actorId === guestId;
        if (!self && role !== 'HOST') throw fail(403, 'HOST_ONLY', 'Only the host can remove someone from the table.');
        if (guestId === tab.customerId) throw fail(409, 'HOST_CANNOT_LEAVE', 'The bill is in the host\'s name; the host cannot leave it.');
        if (!['OPEN', 'FINALIZED'].includes(tab.status)) throw fail(409, 'BILL_CLOSED', 'This bill is already settled.');
        const guest = await tx.dineInTabGuest.findUnique({ where: { dineInTabId_userId: { dineInTabId: tab.id, userId: guestId } } });
        if (!guest || guest.status !== 'ACTIVE') throw fail(404, 'GUEST_NOT_FOUND', 'This person is not at the table.');

        const billRow = await tx.sharedBill.findUnique({
            where: { subjectType_subjectId: { subjectType: SUBJECT_DINE_IN_TAB, subjectId: tab.id } },
            select: { id: true },
        });
        let cancelled = [];
        if (billRow) {
            const bill = await lockBill(tx, billRow.id);
            if (D(bill.paidGhs).gt(0)) throw fail(409, 'BILL_HAS_PAYMENTS', 'Someone has already paid, so the people on this bill cannot change.');
            cancelled = await endPendingRequests(tx, { billId: bill.id, status: 'CANCELLED' });
            await tx.sharedBill.delete({ where: { id: bill.id } });
        }
        await tx.dineInTabGuest.update({
            where: { id: guest.id },
            data: { status: self ? 'LEFT' : 'REMOVED', endedAt: new Date(), endedBy: actorId },
        });
        return { tabId: tab.id, hostId: tab.customerId, guestId, status: self ? 'LEFT' : 'REMOVED', cancelled, splitReset: Boolean(billRow) };
    });
}

/**
 * Inside the table-join transaction (services/dineInTableScanService), after
 * the table row is locked: seat `customerId` as a guest on the host's open
 * tab. Returns { tabId, created: false, role: 'GUEST', guestJoined } or null
 * when shared bills are off or the tab cannot take guests.
 */
async function joinAsGuest(tx, { tab, customerId, businessProfileId }) {
    if (!(await isEnabled(tx))) return null;
    if (tab.customerId == null || tab.status !== 'OPEN') return null;
    const existing = await tx.dineInTabGuest.findUnique({
        where: { dineInTabId_userId: { dineInTabId: tab.id, userId: customerId } },
    });
    if (existing?.status === 'ACTIVE') return { tabId: tab.id, created: false, role: 'GUEST', guestJoined: false, hostId: tab.customerId };
    if (existing?.status === 'REMOVED') {
        throw fail(403, 'REMOVED_FROM_TABLE', 'The host removed you from this table\'s bill. Please ask a waiter.');
    }
    const ownTab = await tx.dineInTab.findFirst({
        where: { businessProfileId, customerId, status: 'OPEN' },
        select: { id: true },
    });
    if (ownTab) throw fail(409, 'OPEN_TAB_ELSEWHERE', 'You already have an open tab at this restaurant.', { tabId: ownTab.id });
    if (existing) {
        await tx.dineInTabGuest.update({ where: { id: existing.id }, data: { status: 'ACTIVE', endedAt: null, endedBy: null, joinedAt: new Date() } });
    } else {
        await tx.dineInTabGuest.create({ data: { dineInTabId: tab.id, userId: customerId } });
    }
    return { tabId: tab.id, created: false, role: 'GUEST', guestJoined: true, hostId: tab.customerId };
}

/** Is `userId` an active guest on the tab? (for the tab reads and ordering) */
async function isActiveGuest(client, tabId, userId) {
    if (!tabId || !Number.isInteger(userId)) return false;
    const delegate = client && client.dineInTabGuest;
    if (!delegate || typeof delegate.findUnique !== 'function') return false;
    const row = await delegate.findUnique({
        where: { dineInTabId_userId: { dineInTabId: tabId, userId } },
        select: { status: true },
    });
    return row?.status === 'ACTIVE';
}

// ── Business views ───────────────────────────────────────────────────────────

/**
 * Attach guests and the shared bill (shares, who paid, "paid by X for Y") to
 * the tabs the business portal reads. A tab with neither is returned as it
 * was. Reads only.
 */
async function withSharedBills(client, tabs) {
    const list = Array.isArray(tabs) ? tabs : [];
    const ids = list.map((t) => t && t.id).filter(Boolean);
    if (!ids.length || !client?.sharedBill || !client?.dineInTabGuest) return list;
    const [enabled, guests, bills] = await Promise.all([
        isEnabled(client).catch(() => false),
        client.dineInTabGuest.findMany({ where: { dineInTabId: { in: ids } }, orderBy: { joinedAt: 'asc' } }),
        client.sharedBill.findMany({
            where: { subjectType: SUBJECT_DINE_IN_TAB, subjectId: { in: ids } },
            include: { shares: { orderBy: { createdAt: 'asc' } } },
        }),
    ]);
    const billIds = bills.map((b) => b.id);
    const payments = billIds.length
        ? await client.sharedBillPayment.findMany({ where: { billId: { in: billIds } }, orderBy: { createdAt: 'asc' } })
        : [];
    const users = await usersById(client, [
        ...guests.map((g) => g.userId),
        ...bills.flatMap((b) => [b.ownerId, ...b.shares.flatMap((s) => [s.userId, s.paidById])]),
        ...payments.flatMap((p) => [p.payerId, p.onBehalfOfId]),
    ]);
    const guestsByTab = new Map();
    for (const g of guests) {
        if (!guestsByTab.has(g.dineInTabId)) guestsByTab.set(g.dineInTabId, []);
        guestsByTab.get(g.dineInTabId).push({ ...personOf(users, g.userId), status: g.status, joinedAt: g.joinedAt });
    }
    const billByTab = new Map(bills.map((b) => [b.subjectId, b]));
    return list.map((t) => {
        if (!t || !t.id) return t;
        const bill = billByTab.get(t.id);
        const billPayments = bill ? payments.filter((p) => p.billId === bill.id) : [];
        return {
            ...t,
            // The counter offers "send the bill to their app" for a cedi
            // table tab only while guests can pay it there.
            sharedBillsEnabled: enabled,
            guests: guestsByTab.get(t.id) || [],
            sharedBill: bill ? {
                ...billView(bill, users, { payments: billPayments }),
                payments: billPayments.map((p) => ({ ...paymentView(p, users), feeGhs: money(p.feeGhs), businessReceivesGhs: money(p.businessReceivesGhs) })),
            } : null,
        };
    });
}

// ── Notifications (after commit; never inside a money transaction) ──────────

function getNotifier(prisma, io) {
    try {
        const NotificationService = require('./notificationService');
        return new NotificationService(prisma, io);
    } catch (err) {
        logger.warn({ err }, '[sharedBill] notification service unavailable');
        return null;
    }
}

async function notifySafely(fn) {
    try { await fn(); } catch (err) { logger.warn({ err }, '[sharedBill] notification failed'); }
}

async function announcePayment(prisma, io, notify) {
    if (!notify) return;
    const notifier = getNotifier(prisma, io);
    const users = await usersById(prisma, [notify.payerId, notify.shareOwnerId]);
    const payerName = users.get(notify.payerId)?.username || 'A friend';
    for (const id of notify.participantIds) io?.to(`user_${id}`).emit('shared_bill_updated', { tabId: notify.tabId, paymentId: notify.paymentId, fullyPaid: notify.fullyPaid });
    for (const card of notify.cards || []) {
        for (const id of [card.requesterId, card.payerId]) {
            io?.to(`user_${id}`).emit('shared_bill_request_updated', { requestId: card.id, status: card.status, messageId: card.messageId, friendshipId: card.friendshipId });
        }
    }
    if (notify.payerId !== notify.shareOwnerId && notifier) {
        await notifySafely(() => notifier.sendNotification({
            userId: notify.shareOwnerId,
            title: `${payerName} paid your bill`,
            body: `${payerName} paid GH₵ ${notify.amount} at ${notify.businessName} for you.`,
            category: 'MONEY',
            actionPayload: { route: `/business-market/dine-in/${notify.tabId}`, action: 'OPEN_SHARED_BILL', tabId: notify.tabId, paymentId: notify.paymentId },
        }));
    }
    if (notify.fullyPaid && notify.billOwnerId !== notify.payerId && notify.billOwnerId !== notify.shareOwnerId && notifier) {
        await notifySafely(() => notifier.sendNotification({
            userId: notify.billOwnerId,
            title: 'Your table\'s bill is paid',
            body: `The bill at ${notify.businessName} (GH₵ ${notify.billTotal}) is fully paid.`,
            category: 'MONEY',
            actionPayload: { route: `/business-market/dine-in/${notify.tabId}`, action: 'OPEN_SHARED_BILL', tabId: notify.tabId },
        }));
    }
    if (notify.fullyPaid) {
        await notifySafely(async () => {
            const { notifyDineInEvent } = require('./bizNotificationService');
            await notifyDineInEvent(prisma, {
                businessProfileId: notify.businessProfileId,
                tabId: notify.tabId,
                type: 'DINE_IN_TAB_PAID',
                title: 'A shared bill is paid',
                body: `A table's bill of GH₵ ${notify.billTotal} was paid in the app.`,
                extraMetadata: { sharedBill: true, currency: 'GHS', totalGhs: notify.billTotal },
                io,
            });
        });
    }
}

async function announceRequest(prisma, io, outcome) {
    const { message, notify, replaced } = outcome;
    const payload = {
        id: message.id,
        friendshipId: message.friendshipId,
        sender: message.sender,
        senderId: message.senderId,
        receiverId: message.receiverId,
        content: message.content,
        messageType: 'BILL_PAY_REQUEST',
        metadata: message.metadata,
        isRead: false,
        createdAt: message.createdAt,
    };
    io?.to(`user_${notify.friendId}`).emit('friend_message', payload);
    io?.to(`friend_chat_${notify.friendshipId}`).emit('friend_message', payload);
    for (const card of replaced || []) {
        for (const id of [card.requesterId, card.payerId]) {
            io?.to(`user_${id}`).emit('shared_bill_request_updated', { requestId: card.id, status: card.status, messageId: card.messageId, friendshipId: card.friendshipId });
        }
    }
    const notifier = getNotifier(prisma, io);
    if (notifier) {
        await notifySafely(() => notifier.sendNotification({
            userId: notify.friendId,
            title: `${notify.requesterName} asked you to pay a bill`,
            body: `${notify.businessName} — ${notify.amountText}. Open the chat to pay or decline.`,
            category: 'MONEY',
            actionPayload: { route: `/friends/chat/${notify.friendshipId}`, action: 'OPEN_SHARED_BILL_REQUEST', friendshipId: notify.friendshipId, payRequestId: outcome.request.id },
        }));
    }
}

async function announceResponse(prisma, io, request) {
    io?.to(`user_${request.requester.id}`).emit('shared_bill_request_updated', { requestId: request.id, status: request.status, messageId: request.messageId, friendshipId: request.friendshipId });
    io?.to(`user_${request.payer.id}`).emit('shared_bill_request_updated', { requestId: request.id, status: request.status, messageId: request.messageId, friendshipId: request.friendshipId });
    if (request.status !== 'DECLINED') return;
    const notifier = getNotifier(prisma, io);
    if (notifier) {
        await notifySafely(() => notifier.sendNotification({
            userId: request.requester.id,
            title: `${request.payer.username || 'Your friend'} declined your bill`,
            body: `They will not pay GH₵ ${request.amountGhs}. You can pay it yourself or ask someone else.`,
            category: 'MONEY',
            actionPayload: { route: `/friends/chat/${request.friendshipId}`, action: 'OPEN_SHARED_BILL_REQUEST', payRequestId: request.id },
        }));
    }
}

async function announceGuestJoined(prisma, io, { tabId, hostId, guestId }) {
    const users = await usersById(prisma, [guestId]);
    const name = users.get(guestId)?.username || 'Someone';
    io?.to(`user_${hostId}`).emit('dine_in_guest_joined', { tabId, guestId, username: name });
    const notifier = getNotifier(prisma, io);
    if (notifier) {
        await notifySafely(() => notifier.sendNotification({
            userId: hostId,
            title: `${name} joined your table`,
            body: 'They are on your bill now. You can remove them from the bill screen.',
            category: 'GENERAL',
            actionPayload: { route: `/business-market/dine-in/${tabId}`, action: 'OPEN_SHARED_BILL', tabId },
        }));
    }
}

async function announceGuestRemoved(prisma, io, outcome) {
    io?.to(`user_${outcome.hostId}`).emit('shared_bill_updated', { tabId: outcome.tabId });
    io?.to(`user_${outcome.guestId}`).emit('dine_in_guest_removed', { tabId: outcome.tabId, status: outcome.status });
}

module.exports = {
    SUBJECT_DINE_IN_TAB,
    SPLIT_MODES,
    isEnabled,
    assertEnabled,
    splitEven,
    allocateProportional,
    computeShares,
    getDineInBill,
    setDineInSplit,
    payShare,
    payMyShare,
    askFriend,
    getRequest,
    respondToRequest,
    getReceipt,
    removeGuest,
    joinAsGuest,
    isActiveGuest,
    assertNoSharedPayments,
    lockTabRow,
    withSharedBills,
    announcePayment,
    announceRequest,
    announceResponse,
    announceGuestJoined,
    announceGuestRemoved,
};
