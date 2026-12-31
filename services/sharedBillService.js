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
//   • Nobody has to split anything. By default each person pays what they
//     ordered; a line nobody had (a waiter's, or one marked shared) is shared
//     evenly by the table, odd pesewa to the first; tax goes in proportion.
//     Anyone at the table can say who had a line (DineInTabLineSplit: claim,
//     unclaim, share) until money is paid on it. Only the host can switch the
//     whole bill to EVEN or CUSTOM amounts, and only before anyone pays. Each
//     person's part is a SharedBillShare, kept up to date by syncBill; a paid
//     share never changes, and later changes fall only on people still to pay.
//   • A share is paid once, in full, from a cedi wallet (User.nativeGhsBalance)
//     by its person, or by an Azaman friend they sent it to in chat (a
//     BILL_PAY_REQUEST card, SharedBillPayRequest). Anyone at the table can
//     also "pay the rest": every unpaid share, each in their name. Either way
//     the bill stays in the host's name; each payment says who paid for whom.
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
const { refuseSecondPayment } = require('./outsidePayments/record');
const saleTax = require('./businessOS/saleTax');
const { commitOperation } = require('../middleware/idempotency');
const logger = require('../src/config/logger');
const { newBillNumber } = require('./billNumber');
const { lineKitchenStates } = require('./businessOS/kitchenRoutingService');
const userBlocks = require('./userBlockService');
const { addTeamBadges } = require('./teamBadgeService');
const { testingTag } = require('./testingBusiness');
const { personName } = require('./names/personName');

const SUBJECT_DINE_IN_TAB = 'DINE_IN_TAB';
const SPLIT_MODES = Object.freeze(['BY_ITEM', 'EVEN', 'CUSTOM']);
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
    // Receipt totals belong to the sale. In particular a settled bill can
    // include a tip that is not part of either the subtotal or the tax.
    if (tab.reservationId && ['PAID', 'CLOSED'].includes(tab.status)
        && tab.subtotalGhs != null && tab.taxTotalGhs != null && tab.grandTotalGhs != null) {
        return { subtotal: q2(tab.subtotalGhs), taxTotal: q2(tab.taxTotalGhs), total: q2(tab.grandTotalGhs) };
    }
    const unpriced = tab.items.filter((item) => lineGhs(item) == null);
    if (unpriced.length) {
        throw fail(409, 'GHS_PRICE_UNAVAILABLE', `${unpriced.length} item(s) on this bill have no cedi price. Please ask a waiter.`);
    }
    const subtotal = tab.items.reduce((sum, item) => sum.plus(lineGhs(item)), new Prisma.Decimal(0));
    // The hotel's offer is fixed when the desk brings the bill. Tax changes
    // apply to the next open bill, never to one already in front of the guest.
    if (tab.reservationId && tab.status === 'FINALIZED' && tab.taxTotalGhs != null) {
        const taxTotal = q2(tab.taxTotalGhs);
        const total = q2(subtotal.plus(taxTotal));
        if (tab.subtotalGhs == null || tab.grandTotalGhs == null
            || !subtotal.eq(tab.subtotalGhs) || !total.eq(tab.grandTotalGhs)) {
            throw fail(409, 'BILL_CHANGED', 'Ask the front desk to check the latest room bill.');
        }
        return { subtotal: q2(subtotal), taxTotal, total };
    }
    const tax = await saleTax.computeDefaultSaleTax(client, tab.businessProfileId, subtotal, 'GHS');
    const taxTotal = q2(tax.taxTotal);
    return { subtotal: q2(subtotal), taxTotal, total: q2(subtotal.plus(taxTotal)) };
}

const assertBillReady = (tab) => {
    if (tab.customerId == null) throw fail(409, 'WALK_IN_CASH_ONLY', 'This tab is paid in cash at the till.');
    if (tab.status === 'OPEN') throw fail(409, 'BILL_NOT_READY', 'The restaurant has not brought the bill yet. Ask for the bill first.');
    if (tab.status !== 'FINALIZED') throw fail(409, 'BILL_CLOSED', 'This bill is already settled.');
};

// ── Who had which line ───────────────────────────────────────────────────────
//
// By default each line is its orderer's (a waiter's line, or a line whose
// orderer has left, is the table's). Anyone at the table can change that for
// a line no money has been paid on: "I had that" (CLAIM adds them), UNCLAIM
// (takes them off) or SHARE (the whole table). A line with nobody on it is
// shared evenly by everyone at the table. The choice is one DineInTabLineSplit
// row per line: ownerIds, where an empty list means "the table".

const LINE_ACTIONS = Object.freeze(['CLAIM', 'UNCLAIM', 'SHARE']);

/** itemId → ownerIds (an empty list: shared by the table). Lines without a row follow the default. */
async function lineSplits(client, tabId) {
    if (!client?.dineInTabLineSplit) return new Map();
    const rows = await client.dineInTabLineSplit.findMany({ where: { dineInTabId: tabId } });
    return new Map(rows.map((r) => [r.itemId, (r.ownerIds || []).map(Number)]));
}

/**
 * Per line, the parts of it that are paid: whose part, and who paid it (a
 * friend may have). A line nobody paid on is absent. Unknown names stay null.
 */
function paidPartsByLine(bill, users) {
    const out = new Map();
    for (const s of bill?.shares || []) {
        if (s.status !== 'PAID' || !Array.isArray(s.breakdown)) continue;
        for (const b of s.breakdown) {
            if (!b || !b.itemId) continue;
            if (!out.has(b.itemId)) out.set(b.itemId, []);
            out.get(b.itemId).push({
                person: personOf(users, s.userId),
                payer: personOf(users, s.paidById),
                paidByFriend: s.paidById != null && s.paidById !== s.userId,
                amountGhs: b.amountGhs != null ? money(b.amountGhs) : null,
                paidAt: s.paidAt || null,
            });
        }
    }
    return out;
}

/** Lines some money has already been paid on: their owners can no longer change. */
function paidLineIds(bill) {
    const ids = new Set();
    for (const s of bill?.shares || []) {
        if (s.status !== 'PAID' || !Array.isArray(s.breakdown)) continue;
        for (const b of s.breakdown) if (b && b.itemId) ids.add(b.itemId);
    }
    return ids;
}

const asMap = (claims) => (claims instanceof Map ? claims : new Map(Object.entries(claims || {})));

/**
 * Who pays for a line. `everyone` is everyone at the table; `unpaid` the
 * people whose part is not paid yet. A line money was paid on keeps the
 * owners it had then; any other line only falls on people still to pay.
 */
function lineOwners(item, { claims, everyone, unpaid, locked }) {
    const present = new Set(everyone);
    const chosen = claims.has(item.id) ? claims.get(item.id) : [item.addedBy];
    let owners = [...new Set(chosen.map(Number))].filter((id) => present.has(id));
    const shared = owners.length === 0;
    if (shared) owners = everyone.slice();
    if (!locked.has(item.id)) {
        const open = new Set(unpaid);
        owners = owners.filter((id) => open.has(id));
        if (!owners.length) owners = unpaid.slice();
    }
    // Keep the table's order (host first), so the odd pesewa is predictable.
    const order = new Map(everyone.map((id, i) => [id, i]));
    owners.sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0));
    return { owners, shared };
}

/**
 * By item: every line's price split evenly between its owners (the odd
 * pesewa to the first), then what is still owed on the bill (the total less
 * what has been paid, so tax and service too) shared among the people still
 * to pay in proportion to their lines. Before anyone pays this is exactly
 * "your lines plus your part of the tax"; afterwards a paid share never
 * changes. Returns [{ userId, pesewas, breakdown }] for the people still to pay.
 */
function byItemParts({ tab, people, totals, claims, paidShares = [] }) {
    const everyone = people.map((p) => p.userId);
    const paidUsers = new Set(paidShares.map((s) => s.userId));
    const unpaid = everyone.filter((id) => !paidUsers.has(id));
    if (!unpaid.length) return [];
    const locked = paidLineIds({ shares: paidShares });
    const claimMap = asMap(claims);
    const remaining = toPesewas(totals.total) - paidShares.reduce((a, s) => a + toPesewas(s.amountGhs), 0n);
    const lines = new Map(unpaid.map((id) => [id, { pesewas: 0n, breakdown: [] }]));
    for (const item of tab.items) {
        const { owners } = lineOwners(item, { claims: claimMap, everyone, unpaid, locked });
        const parts = splitEven(toPesewas(lineGhs(item)), owners.length);
        owners.forEach((userId, i) => {
            const mine = lines.get(userId);
            if (!mine || parts[i] <= 0n) return;
            mine.pesewas += parts[i];
            mine.breakdown.push({
                itemId: item.id,
                name: item.name,
                quantity: item.quantity,
                amountGhs: money(fromPesewas(parts[i])),
                sharedWith: owners.length,
            });
        });
    }
    if (remaining <= 0n) return [];
    const weights = unpaid.map((id) => lines.get(id).pesewas);
    const amounts = allocateProportional(remaining, weights);
    return unpaid.map((userId, i) => {
        const { pesewas, breakdown } = lines.get(userId);
        const extra = amounts[i] - pesewas;
        const out = breakdown.slice();
        if (extra !== 0n) {
            out.push({
                itemId: null,
                name: extra > 0n ? 'Tax' : 'Adjustment',
                quantity: 1,
                amountGhs: money(fromPesewas(extra)),
                sharedWith: null,
            });
        }
        return { userId, pesewas: amounts[i], breakdown: out };
    });
}

/**
 * The shares a split gives, before anything is written: [{ userId, amount (Decimal), breakdown }].
 * People whose part is zero get no share. BY_ITEM follows the line choices
 * (`claims`: itemId → ownerIds); EVEN and CUSTOM are the host's.
 */
function computeShares({ mode, tab, people, totals, amounts, claims }) {
    const total = toPesewas(totals.total);
    const ids = people.map((p) => p.userId);
    const isParticipant = new Set(ids);
    const result = (parts, breakdowns = {}) => ids
        .map((userId, i) => ({ userId, pesewas: parts[i], breakdown: breakdowns[userId] || null }))
        .filter((s) => s.pesewas > 0n)
        .map((s) => ({ userId: s.userId, amount: fromPesewas(s.pesewas), breakdown: s.breakdown }));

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
        const parts = new Map(byItemParts({ tab, people, totals, claims }).map((p) => [p.userId, p]));
        return result(ids.map((id) => parts.get(id)?.pesewas || 0n),
            Object.fromEntries([...parts.values()].map((p) => [p.userId, p.breakdown])));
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

/** Payments outside Azaman for parts of this bill that wait, or brought some of the money. */
async function partsBeingChecked(client, billId) {
    // Older unit adapters have no such table.
    if (typeof client?.outsidePayment?.count !== 'function') return 0;
    const shares = await client.sharedBillShare.findMany({ where: { billId, status: 'UNPAID' }, select: { id: true } });
    if (!shares.length) return 0;
    return client.outsidePayment.count({
        where: { kind: 'TABLE_SHARE', billId: { in: shares.map((s) => s.id) }, OR: [{ status: 'WAITING' }, { received: { gt: 0 } }] },
    });
}

/** Are people at this table paying their own parts, in Azaman or outside it? */
async function paidByShares(client, tabId) {
    const bill = await client.sharedBill.findUnique({
        where: { subjectType_subjectId: { subjectType: SUBJECT_DINE_IN_TAB, subjectId: String(tabId) } }, select: { id: true, paidGhs: true },
    });
    return Boolean(bill && (D(bill.paidGhs).gt(0) || await partsBeingChecked(client, bill.id)));
}

async function assertNothingBeingChecked(client, billId) {
    if (await partsBeingChecked(client, billId)) {
        throw fail(409, 'PAYMENT_BEING_CHECKED', 'Somebody sent proof of paying their part. The split stays as it is until the restaurant has checked it.');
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
        select: { id: true, username: true, displayName: true, profilePictureUrl: true },
    });
    return new Map(rows.map((u) => [u.id, u]));
}

const personOf = (users, id) => {
    if (id == null) return null;
    const u = users.get(id);
    return { id, username: u?.username || null, displayName: u?.displayName || null, profilePictureUrl: u?.profilePictureUrl || null };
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
 * Everything the table bill screen needs: who is at the table, every line,
 * who ordered it and who is paying for it, the bill with each share's status
 * (once the restaurant has brought it), and what the viewer can do.
 * Reading a finalized tab brings its bill up to date first (syncBill).
 */
async function getDineInBill(prisma, { tabId, viewerId }) {
    await assertEnabled(prisma);
    const tab = await tabForView(prisma, String(tabId || ''));
    if (!tab) throw fail(404, 'TAB_NOT_FOUND', 'Tab not found.');
    const role = await tabRoleOf(prisma, tab, viewerId);
    if (!role) throw fail(404, 'TAB_NOT_FOUND', 'Tab not found.');
    if (tab.status !== 'FINALIZED' || tab.customerId == null || tab.currency !== 'GHS') {
        return buildDineInView(prisma, tab, { viewerId, role });
    }
    return prisma.$transaction(async (tx) => {
        const locked = await lockTab(tx, tab.id);
        if (locked.status === 'FINALIZED') {
            try {
                await syncBill(tx, locked);
            } catch (err) {
                // An unpriced line or an empty bill: show the tab, say why.
                if (!err.httpStatus) throw err;
            }
        }
        const fresh = await tabForView(tx, tab.id);
        return buildDineInView(tx, fresh, { viewerId, role: await tabRoleOf(tx, fresh, viewerId) });
    });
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
    const claims = await lineSplits(client, tab.id);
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

    const mode = bill ? (bill.splitMode === 'WHOLE' ? 'BY_ITEM' : bill.splitMode) : 'BY_ITEM';
    const paidShares = bill ? bill.shares.filter((s) => s.status === 'PAID') : [];
    const everyone = people.map((p) => p.userId);
    const paidUsers = new Set(paidShares.map((s) => s.userId));
    const unpaid = everyone.filter((id) => !paidUsers.has(id));
    const locked = paidLineIds(bill);
    const paidParts = paidPartsByLine(bill, users);
    const kitchen = new Map(lineKitchenStates(tab.items, tab.kitchenOrders).map((l) => [l.tabItemId, l]));
    const open = !bill || bill.status === 'OPEN';
    const lineOpen = ['OPEN', 'FINALIZED'].includes(tab.status) && open && mode === 'BY_ITEM';

    // Before the restaurant brings the bill there is no SharedBill yet: what
    // each person would pay by what they ordered, from the same arithmetic.
    let preview = null;
    if (totals && !bill && totals.total.gt(0)) {
        const perPerson = (m) => computeShares({ mode: m, tab, people, totals, claims })
            .map((s) => ({ userId: s.userId, amountGhs: money(s.amount) }));
        preview = { byItem: perPerson('BY_ITEM'), even: perPerson('EVEN') };
    }

    const myShare = bill && viewerId != null ? bill.shares.find((s) => s.userId === viewerId) || null : null;
    const remaining = bill ? D(bill.totalGhs).minus(D(bill.paidGhs)) : null;
    const viewerPaid = viewerId != null && paidUsers.has(viewerId);

    return {
        tabId: tab.id,
        status: tab.status,
        currency: tab.currency || null,
        business: tab.businessProfile
            ? { id: tab.businessProfile.id, businessName: tab.businessProfile.businessName, logoUrl: tab.businessProfile.logoUrl || null, ...testingTag(tab.businessProfile) }
            : null,
        table: tab.table ? { id: tab.table.id, label: tab.table.label } : null,
        viewer: viewerId != null ? {
            id: viewerId,
            role,
            // The host alone changes how the whole bill is split, until money moves.
            canChangeSplit: role === 'HOST' && tab.status === 'FINALIZED' && open && !paidShares.length,
            canPayRest: tab.status === 'FINALIZED' && open && remaining != null && remaining.gt(0),
            myShare: myShare ? { id: myShare.id, amountGhs: money(myShare.amountGhs), status: myShare.status } : null,
        } : null,
        split: {
            mode,
            locked: paidShares.length > 0,
            // Anyone at the table may say who had a line, on these terms.
            linesOpen: lineOpen,
        },
        people: people.map((p) => ({ ...personOf(users, p.userId), role: p.role, joinedAt: p.joinedAt, paid: paidUsers.has(p.userId) })),
        leftOrRemoved: removed.map((g) => ({ ...personOf(users, g.userId), status: g.status })),
        items: tab.items.map((item) => {
            const { owners, shared } = lineOwners(item, { claims, everyone, unpaid: unpaid.length ? unpaid : everyone, locked });
            const isLocked = locked.has(item.id);
            const mine = viewerId != null && owners.includes(viewerId);
            return {
                id: item.id,
                name: item.name,
                quantity: item.quantity,
                unitPriceGhs: item.unitPriceGhs != null ? money(item.unitPriceGhs) : null,
                lineTotalGhs: lineGhs(item) != null ? money(lineGhs(item)) : null,
                orderedBy: customerIds.has(item.addedBy) ? personOf(users, item.addedBy) : null,
                addedByStaff: !customerIds.has(item.addedBy),
                addedAt: item.addedAt,
                // Who pays for this line under a by-item split.
                paidForBy: owners.map((id) => personOf(users, id)),
                sharedByTable: shared,
                chosen: claims.has(item.id),
                locked: isLocked,
                // Who has paid their part of this line (empty when none yet).
                paidBy: paidParts.get(item.id) || [],
                // How far the kitchen got with it, and since when (null when not stored).
                kitchenState: kitchen.get(item.id)?.kitchenState || 'NOT_SENT',
                kitchenStateSince: kitchen.get(item.id)?.kitchenStateSince || null,
                mine,
                canClaim: lineOpen && !isLocked && !viewerPaid && !(mine && owners.length === 1 && !shared),
                canUnclaim: lineOpen && !isLocked && mine && !shared,
                canShare: lineOpen && !isLocked && !shared,
            };
        }),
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

// ── The bill and its shares ──────────────────────────────────────────────────

const findBillRow = (client, tabId) => client.sharedBill.findUnique({
    where: { subjectType_subjectId: { subjectType: SUBJECT_DINE_IN_TAB, subjectId: tabId } },
    select: { id: true },
});

const tabForView = (client, tabId) => client.dineInTab.findUnique({
    where: { id: tabId },
    include: {
        items: { orderBy: { addedAt: 'asc' } },
        businessProfile: { select: { id: true, businessName: true, isTesting: true, logoUrl: true, userId: true } },
        table: { select: { id: true, label: true } },
        kitchenOrders: {
            select: {
                status: true, sentAt: true, startedAt: true, readyAt: true, servedAt: true, confirmedAt: true, releasedAt: true,
                items: { select: { dineInTabItemId: true, quantity: true, status: true } },
            },
        },
    },
});

/**
 * Inside the caller's transaction, with the tab locked and finalized: make
 * the bill and its unpaid shares match the table as it is now. The bill is
 * created on first use, split by what each person ordered. Paid shares never
 * change. Before anyone pays the totals follow the tab; afterwards they are
 * fixed. BY_ITEM is recomputed among the people still to pay; EVEN is
 * recomputed only before the first payment; CUSTOM amounts stay as the host
 * set them, unless the people at the table changed (then the bill goes back
 * to BY_ITEM). A share whose amount changes loses any card sent for it.
 * Returns { bill, cancelled }.
 */
async function syncBill(tx, tab) {
    const totals = await tabTotals(tx, tab);
    const row = await findBillRow(tx, tab.id);
    let bill;
    if (!row) {
        if (!totals.total.gt(0)) throw fail(409, 'EMPTY_BILL', 'There is nothing on this bill to pay.');
        const created = await tx.sharedBill.create({
            data: {
                subjectType: SUBJECT_DINE_IN_TAB,
                subjectId: tab.id,
                businessProfileId: tab.businessProfileId,
                ownerId: tab.customerId,
                subtotalGhs: totals.subtotal,
                taxTotalGhs: totals.taxTotal,
                totalGhs: totals.total,
                splitMode: 'BY_ITEM',
            },
        });
        bill = await lockBill(tx, created.id);
    } else {
        bill = await lockBill(tx, row.id);
    }
    if (bill.status !== 'OPEN') return { bill, cancelled: [] };
    // Somebody paid the restaurant directly and waits for its answer: what each
    // person owes stands still until then.
    if (await partsBeingChecked(tx, bill.id)) return { bill, cancelled: [] };

    const paidShares = bill.shares.filter((s) => s.status === 'PAID');
    const people = await tabParticipants(tx, tab);
    let mode = bill.splitMode === 'WHOLE' ? 'BY_ITEM' : bill.splitMode;
    const billData = {};
    if (!paidShares.length) {
        if (!totals.total.gt(0)) throw fail(409, 'EMPTY_BILL', 'There is nothing on this bill to pay.');
        if (!D(bill.totalGhs).eq(totals.total) || !D(bill.taxTotalGhs).eq(totals.taxTotal) || !D(bill.subtotalGhs).eq(totals.subtotal)) {
            Object.assign(billData, { subtotalGhs: totals.subtotal, taxTotalGhs: totals.taxTotal, totalGhs: totals.total });
        }
        if (mode === 'CUSTOM') {
            const atTable = new Set(people.map((p) => p.userId));
            const sum = bill.shares.reduce((a, s) => a.plus(D(s.amountGhs)), new Prisma.Decimal(0));
            if (bill.shares.some((s) => !atTable.has(s.userId)) || !sum.eq(totals.total)) mode = 'BY_ITEM';
        }
    }
    if (mode !== bill.splitMode) billData.splitMode = mode;
    if (Object.keys(billData).length) {
        await tx.sharedBill.update({ where: { id: bill.id }, data: billData });
        bill = await lockBill(tx, bill.id);
    }
    const billTotals = { subtotal: D(bill.subtotalGhs), taxTotal: D(bill.taxTotalGhs), total: D(bill.totalGhs) };

    let target = null;
    if (mode === 'BY_ITEM') {
        const claims = await lineSplits(tx, tab.id);
        target = byItemParts({ tab, people, totals: billTotals, claims, paidShares })
            .filter((p) => p.pesewas > 0n)
            .map((p) => ({ userId: p.userId, amount: fromPesewas(p.pesewas), breakdown: p.breakdown }));
    } else if (mode === 'EVEN' && !paidShares.length) {
        target = computeShares({ mode: 'EVEN', tab, people, totals: billTotals });
    }
    if (!target) return { bill, cancelled: [] };
    const cancelled = await applyShares(tx, bill, target);
    return { bill: await lockBill(tx, bill.id), cancelled };
}

/** Write the unpaid shares; paid ones are never touched. Returns the cards cancelled. */
async function applyShares(tx, bill, target) {
    const unpaid = bill.shares.filter((s) => s.status === 'UNPAID');
    const paidUsers = new Set(bill.shares.filter((s) => s.status === 'PAID').map((s) => s.userId));
    const wanted = new Map(target.filter((s) => !paidUsers.has(s.userId)).map((s) => [s.userId, s]));
    const cancelled = [];
    for (const s of unpaid) {
        const next = wanted.get(s.userId);
        if (!next) {
            cancelled.push(...await endPendingRequests(tx, { shareIds: [s.id], status: 'CANCELLED' }));
            await tx.sharedBillShare.delete({ where: { id: s.id } });
            continue;
        }
        wanted.delete(s.userId);
        const sameAmount = D(s.amountGhs).eq(next.amount);
        if (!sameAmount) cancelled.push(...await endPendingRequests(tx, { shareIds: [s.id], status: 'CANCELLED' }));
        if (!sameAmount || JSON.stringify(s.breakdown ?? null) !== JSON.stringify(next.breakdown ?? null)) {
            await tx.sharedBillShare.update({
                where: { id: s.id },
                data: { amountGhs: next.amount, breakdown: next.breakdown ?? Prisma.DbNull },
            });
        }
    }
    for (const s of wanted.values()) {
        await tx.sharedBillShare.create({
            data: { billId: bill.id, userId: s.userId, amountGhs: s.amount, breakdown: s.breakdown ?? Prisma.DbNull },
        });
    }
    return cancelled;
}

/**
 * PUT /api/shared-bills/dine-in/:tabId/split { mode, amounts? } — the host
 * changes how the whole bill is split: BY_ITEM (the default), EVEN, or CUSTOM
 * amounts that add up to the bill. Only before anyone has paid; cards sent to
 * friends for the old shares are cancelled. Everyone at the table is told.
 */
async function setDineInSplit(prisma, { tabId, userId, mode, amounts }) {
    await assertEnabled(prisma);
    const splitMode = String(mode || '').toUpperCase();
    if (!SPLIT_MODES.includes(splitMode)) {
        throw fail(400, 'INVALID_SPLIT_MODE', `Split mode must be one of ${SPLIT_MODES.join(', ')}.`);
    }
    return prisma.$transaction(async (tx) => {
        await assertEnabled(tx);
        const tab = await lockTab(tx, tabId);
        const role = await tabRoleOf(tx, tab, userId);
        if (!role) throw fail(404, 'TAB_NOT_FOUND', 'Tab not found.');
        if (role !== 'HOST') throw fail(403, 'HOST_ONLY', 'Only the person whose name the bill is in can change the split.');
        assertBillReady(tab);
        const synced = await syncBill(tx, tab);
        let bill = synced.bill;
        if (D(bill.paidGhs).gt(0) || bill.status !== 'OPEN') {
            throw fail(409, 'SPLIT_LOCKED', 'Someone has already paid, so the split can no longer change.');
        }
        await assertNothingBeingChecked(tx, bill.id);
        const people = await tabParticipants(tx, tab);
        const previousMode = bill.splitMode;
        // A new split replaces every share, so every card out is cancelled.
        const cancelled = [...synced.cancelled, ...await endPendingRequests(tx, { billId: bill.id, status: 'CANCELLED' })];
        const billTotals = { subtotal: D(bill.subtotalGhs), taxTotal: D(bill.taxTotalGhs), total: D(bill.totalGhs) };
        if (splitMode === 'CUSTOM') {
            const shares = computeShares({ mode: 'CUSTOM', tab, people, totals: billTotals, amounts });
            await tx.sharedBill.update({ where: { id: bill.id }, data: { splitMode } });
            bill = await lockBill(tx, bill.id);
            cancelled.push(...await applyShares(tx, bill, shares));
        } else {
            await tx.sharedBill.update({ where: { id: bill.id }, data: { splitMode } });
            cancelled.push(...(await syncBill(tx, tab)).cancelled);
        }
        const full = await tabForView(tx, tab.id);
        return {
            view: await buildDineInView(tx, full, { viewerId: userId, role }),
            people,
            cancelled,
            changed: { tabId: tab.id, actorId: userId, from: previousMode, to: splitMode, businessName: full.businessProfile?.businessName || null },
        };
    });
}

/**
 * PUT /api/shared-bills/dine-in/:tabId/lines/:itemId { action } — anyone at
 * the table says who had a line: CLAIM ("I had that"), UNCLAIM, or SHARE
 * (the whole table). Only while the bill is split by item, never on a line
 * money has been paid on, and not by someone whose own part is already paid.
 */
async function setLineSplit(prisma, { tabId, userId, itemId, action }) {
    await assertEnabled(prisma);
    const act = String(action || '').toUpperCase();
    if (!LINE_ACTIONS.includes(act)) {
        throw fail(400, 'INVALID_LINE_ACTION', `Action must be one of ${LINE_ACTIONS.join(', ')}.`);
    }
    return prisma.$transaction(async (tx) => {
        await assertEnabled(tx);
        const tab = await lockTab(tx, tabId);
        const role = await tabRoleOf(tx, tab, userId);
        if (!role) throw fail(404, 'TAB_NOT_FOUND', 'Tab not found.');
        if (tab.customerId == null) throw fail(409, 'WALK_IN_CASH_ONLY', 'This tab is paid in cash at the till.');
        if (!['OPEN', 'FINALIZED'].includes(tab.status)) throw fail(409, 'BILL_CLOSED', 'This bill is already settled.');
        const item = tab.items.find((i) => i.id === String(itemId || ''));
        if (!item) throw fail(404, 'ITEM_NOT_FOUND', 'This item is not on the bill.');

        const row = await findBillRow(tx, tab.id);
        const bill = row ? await lockBill(tx, row.id) : null;
        if (bill) {
            if (bill.status !== 'OPEN') throw fail(409, 'BILL_CLOSED', 'This bill is already settled.');
            await assertNothingBeingChecked(tx, bill.id);
            if (!['BY_ITEM', 'WHOLE'].includes(bill.splitMode)) {
                throw fail(409, 'SPLIT_NOT_BY_ITEM', 'The host has split this bill another way, so lines are not shared out one by one.');
            }
            if (paidLineIds(bill).has(item.id)) {
                throw fail(409, 'LINE_ALREADY_PAID', 'Someone has already paid for this item, so who had it can no longer change.');
            }
            if (act !== 'UNCLAIM' && bill.shares.some((s) => s.userId === userId && s.status === 'PAID')) {
                throw fail(409, 'YOUR_SHARE_PAID', 'Your part is already paid. To cover more, use Pay the rest.');
            }
        }
        const people = await tabParticipants(tx, tab);
        const present = new Set(people.map((p) => p.userId));
        const claims = await lineSplits(tx, tab.id);
        const current = (claims.has(item.id) ? claims.get(item.id) : [item.addedBy]).filter((id) => present.has(id));
        let next;
        if (act === 'SHARE') next = [];
        else if (act === 'CLAIM') next = current.length ? [...new Set([...current, userId])] : [userId];
        else next = current.filter((id) => id !== userId);
        await tx.dineInTabLineSplit.upsert({
            where: { itemId: item.id },
            update: { ownerIds: next, updatedById: userId },
            create: { dineInTabId: tab.id, itemId: item.id, ownerIds: next, updatedById: userId },
        });
        const cancelled = tab.status === 'FINALIZED' ? (await syncBill(tx, tab)).cancelled : [];
        const full = await tabForView(tx, tab.id);
        return { view: await buildDineInView(tx, full, { viewerId: userId, role }), people, cancelled };
    });
}

// ── Pay ──────────────────────────────────────────────────────────────────────

const receiptRefFor = (tx) => newBillNumber((receiptRef) => tx.sharedBillPayment.findUnique({ where: { receiptRef }, select: { id: true } }));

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

/** The restaurant a payment goes to, checked against the payer. */
async function payableBusiness(tx, bill, payerId) {
    const business = await tx.businessProfile.findUnique({
        where: { id: bill.businessProfileId },
        select: { id: true, userId: true, businessName: true, isSuspended: true },
    });
    if (!business) throw fail(404, 'BUSINESS_NOT_FOUND', 'The restaurant was not found.');
    if (business.userId === payerId) throw fail(403, 'OWN_BUSINESS', 'You cannot pay your own restaurant from your wallet.');
    return business;
}

const assertFinalized = (tab) => {
    if (tab.status !== 'FINALIZED') {
        throw fail(409, tab.status === 'OPEN' ? 'BILL_NOT_READY' : 'BILL_CLOSED',
            tab.status === 'OPEN' ? 'The bill is not ready yet.' : 'This bill is already settled.');
    }
};

/**
 * One share is paid, however the money went: mark it, add it to the bill, end
 * the cards sent for it, and close the tab with the last one. The tab and the
 * bill are locked. `method` is how the tab reads when this one paid all of it.
 */
async function markSharePaid(tx, { tab, bill, share, payerId, amount, paymentId, method, request = null }) {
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
                paymentMethod: paymentCount > 1 ? 'SPLIT' : method,
            },
        });
        if (closed.count !== 1) throw fail(409, 'BILL_STATE_CONFLICT', 'This bill changed. Please reload it.');
        await require('./tableState').tableLeft(tx, tab.tableId, now);
    }
    return { fullyPaid, cards, paidGhs };
}

/**
 * Move the money for one unpaid share, inside the caller's transaction (the
 * tab and the bill are locked): payer's cedi wallet → the business, less the
 * fee; a balanced GHS ledger entry; the business's income line; a history row
 * on each side; the share marked paid; the tab closed when the bill is fully
 * paid. Returns { payment, fullyPaid, cards, bill } (bill: paid so far).
 */
async function settleShare(tx, { tab, bill, share, payerId, request = null, business, pct }) {
    // The restaurant has the money for this part, or for the whole table, or has
    // a proof to check first.
    await refuseSecondPayment(tx, 'TABLE', tab.id);
    await refuseSecondPayment(tx, 'TABLE_SHARE', share.id);
    const amount = q2(share.amountGhs);
    const remaining = D(bill.totalGhs).minus(D(bill.paidGhs));
    if (amount.gt(remaining)) throw fail(409, 'BILL_STATE_CONFLICT', 'This bill changed. Please reload it.');
    const fee = q2(amount.times(pct));
    const businessReceives = amount.minus(fee);

    // LIMIT-BASED KYC: an account whose identity is not verified may pay only
    // inside the admin-set caps, checked here under a per-account lock.
    await require('./kycLimitService').assertFundingAllowedTx(tx, {
        userId: payerId, currency: 'GHS', amountGhs: amount.toFixed(2),
    });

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

    const onBehalf = share.userId !== payerId;
    const paymentId = crypto.randomUUID();
    const ledgerKey = `ledger:shared-bill:pay:${share.id}`;
    const lines = [{ account: `ghs:user:${payerId}:liability`, debit: amount.toFixed(2) }];
    if (businessReceives.gt(0)) lines.push({ account: `ghs:user:${business.userId}:liability`, credit: businessReceives.toFixed(2) });
    if (fee.gt(0)) lines.push({ account: 'revenue:fees:ghs', credit: fee.toFixed(2) });
    await ledger.post(tx, {
        idempotencyKey: ledgerKey,
        entryType: 'BUSINESS_PAYMENT',
        description: onBehalf
            ? 'Shared bill share paid by someone else in cedis — liability moved payer→business, fee realized'
            : 'Shared bill share paid in cedis — liability moved payer→business, fee realized',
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
            receiptRef: await receiptRefFor(tx),
            ledgerKey,
        },
    });
    const { fullyPaid, cards, paidGhs } = await markSharePaid(tx, {
        tab, bill, share, payerId, amount, paymentId, method: 'AZAMAN_BALANCE', request,
    });

    // The business's books: one bill, one income line per payment.
    await tx.businessLedgerEntry.create({
        data: {
            businessProfileId: business.id,
            type: 'INCOME',
            category: 'DINE_IN',
            description: (onBehalf
                ? `Dine-in bill share paid by someone else (${tab.id.substring(0, 8)})`
                : `Dine-in bill share (${tab.id.substring(0, 8)})`).slice(0, 500),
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
    return {
        payment,
        fullyPaid,
        cards,
        bill: { ...bill, paidGhs, status: fullyPaid ? 'PAID' : bill.status },
    };
}

/**
 * One share the restaurant says it was paid directly (services/outsidePayments).
 * No wallet, fee, platform ledger or history row: Azaman moved nothing. The
 * caller holds the tab and the bill, and writes the income line.
 */
async function settleShareOutside(tx, { tab, billId, shareId, method }) {
    const bill = await lockBill(tx, billId);
    const share = bill.shares.find((s) => s.id === shareId);
    if (!share || share.status !== 'UNPAID') throw fail(409, 'SHARE_ALREADY_PAID', 'This part of the bill has already been paid.');
    assertFinalized(tab);
    const amount = q2(share.amountGhs);
    if (amount.gt(D(bill.totalGhs).minus(D(bill.paidGhs)))) throw fail(409, 'BILL_STATE_CONFLICT', 'This bill changed. Please reload it.');
    const payment = await tx.sharedBillPayment.create({
        data: {
            billId, shareId, payerId: share.userId, onBehalfOfId: share.userId, amountGhs: amount, feeGhs: new Prisma.Decimal(0),
            businessReceivesGhs: amount, receiptRef: await receiptRefFor(tx), ledgerKey: `outside:shared-bill:${shareId}`,
        },
    });
    const { fullyPaid } = await markSharePaid(tx, { tab, bill, share, payerId: share.userId, amount, paymentId: payment.id, method });
    return { payment, fullyPaid };
}

/**
 * Pay one share in full from the payer's cedi wallet. Either the share is the
 * payer's own, or `payRequestId` is a waiting request that its owner sent to
 * this payer. With `expectedAmountGhs`, a share that changed since the payer
 * looked (someone said who had a line) is refused, nothing written.
 * Returns { replay, response, notify } — `notify` is what to tell people once
 * the transaction has committed.
 */
async function payShare(prisma, { shareId, tabId = null, payerId, payRequestId = null, expectedAmountGhs = null, financialOperation = null }) {
    await assertEnabled(prisma);
    if (!Number.isInteger(payerId) || payerId <= 0) throw fail(401, 'AUTH_REQUIRED', 'Please sign in again.');
    const expected = parseExpected(expectedAmountGhs);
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
        assertFinalized(tab);
        if (expected && !D(share.amountGhs).eq(expected)) {
            throw fail(409, 'SHARE_CHANGED', `Your part changed to ${cedis(share.amountGhs)}. Please check it and pay again.`,
                { amountGhs: money(share.amountGhs) });
        }
        const business = await payableBusiness(tx, bill, payerId);
        const settled = await settleShare(tx, { tab, bill, share, payerId, request, business, pct: await feePct(tx) });

        const response = await paymentResponse(tx, settled.payment.id, { alreadyPaid: false });
        // Paying one share: the claim commits with the money.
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
                payerId,
                payments: [{ shareOwnerId: share.userId, amount: money(share.amountGhs), paymentId: settled.payment.id }],
                fullyPaid: settled.fullyPaid,
                billTotal: money(bill.totalGhs),
                participantIds: participants.map((p) => p.userId),
                cards: settled.cards,
                paymentId: settled.payment.id,
            },
        };
    });
}

function parseExpected(value) {
    if (value == null || value === '') return null;
    const raw = typeof value === 'number' ? String(value) : value;
    if (typeof raw !== 'string' || !GHS_AMOUNT_RE.test(raw.trim())) {
        throw fail(400, 'INVALID_AMOUNT', 'Amounts are in cedis, with at most two decimals (for example 12.50).');
    }
    return q2(raw.trim());
}

/**
 * POST /api/shared-bills/dine-in/:tabId/pay { shareId?, expectedAmountGhs? }
 * — pay my part of the bill. Nobody has to split first: by default each
 * person's part is what they ordered (lines nobody had shared evenly), so
 * anyone at the table can pay as soon as the restaurant brings the bill.
 */
async function payMyShare(prisma, { tabId, payerId, shareId = null, expectedAmountGhs = null, financialOperation = null }) {
    await assertEnabled(prisma);
    if (shareId) return payShare(prisma, { shareId, tabId, payerId, expectedAmountGhs, financialOperation });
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
        assertBillReady(tab);
        const { bill } = await syncBill(tx, tab);
        const share = bill.shares.find((s) => s.userId === payerId);
        if (!share) throw fail(409, 'NO_SHARE', 'Nothing on this bill is yours to pay. You can pay the rest for the table.');
        return share.id;
    });
    return payShare(prisma, { shareId: mine, tabId, payerId, expectedAmountGhs, financialOperation });
}

/**
 * POST /api/shared-bills/dine-in/:tabId/pay-rest { expectedAmountGhs? } —
 * "I'll get this": anyone at the table pays everything still owed. Each unpaid
 * share is paid in the payer's name for its person ("paid by Kofi for Ama"),
 * all in one transaction under one Idempotency-Key; the tab closes.
 */
async function payRest(prisma, { tabId, payerId, expectedAmountGhs = null, financialOperation = null }) {
    await assertEnabled(prisma);
    if (!Number.isInteger(payerId) || payerId <= 0) throw fail(401, 'AUTH_REQUIRED', 'Please sign in again.');
    const expected = parseExpected(expectedAmountGhs);
    return prisma.$transaction(async (tx) => {
        await assertEnabled(tx);
        const tab = await lockTab(tx, tabId);
        const role = await tabRoleOf(tx, tab, payerId);
        if (!role) throw fail(404, 'TAB_NOT_FOUND', 'Tab not found.');
        if (tab.status !== 'FINALIZED') {
            // The same person asking again after it went through: the receipts.
            const row = await findBillRow(tx, tab.id);
            const mine = row
                ? await tx.sharedBillPayment.findMany({ where: { billId: row.id, payerId }, orderBy: { createdAt: 'asc' } })
                : [];
            if (tab.status === 'CLOSED' && mine.length) {
                const receipts = [];
                for (const p of mine) receipts.push(await receiptFor(tx, p.id));
                return { replay: true, response: restResponse(receipts, { alreadyPaid: true }), notify: null };
            }
            assertBillReady(tab);
        }
        const { bill } = await syncBill(tx, tab);
        const unpaid = bill.shares.filter((s) => s.status === 'UNPAID');
        const owed = unpaid.reduce((a, s) => a.plus(D(s.amountGhs)), new Prisma.Decimal(0));
        if (!unpaid.length || !owed.gt(0)) throw fail(409, 'BILL_CLOSED', 'This bill is already settled.');
        if (expected && !owed.eq(expected)) {
            throw fail(409, 'AMOUNT_CHANGED', `What is left to pay changed to ${cedis(owed)}. Please check it and pay again.`,
                { amountGhs: money(owed) });
        }
        const business = await payableBusiness(tx, bill, payerId);
        const wallet = await tx.user.findUnique({ where: { id: payerId }, select: { nativeGhsBalance: true } });
        if (!wallet || D(wallet.nativeGhsBalance).lt(owed)) {
            throw fail(402, 'INSUFFICIENT_FUNDS', `You need ${cedis(owed)} in your cedi wallet to pay the rest.`);
        }
        // "Per payment" for limited accounts means per request: the whole rest is
        // checked as one payment first (each share is then checked as it settles).
        await require('./kycLimitService').assertFundingAllowedTx(tx, { userId: payerId, currency: 'GHS', amountGhs: owed.toFixed(2) });
        const pct = await feePct(tx);
        let current = bill;
        const settledAll = [];
        for (const share of unpaid) {
            const settled = await settleShare(tx, { tab, bill: current, share, payerId, business, pct });
            current = settled.bill;
            settledAll.push({ share, ...settled });
        }
        const receipts = [];
        for (const s of settledAll) receipts.push(await receiptFor(tx, s.payment.id));
        const response = restResponse(receipts, { alreadyPaid: false });
        // Paying the rest: the claim commits with the money.
        await commitOperation(tx, financialOperation, 200, response);
        const participants = await tabParticipants(tx, tab);
        const last = settledAll[settledAll.length - 1];
        return {
            replay: false,
            response,
            notify: {
                tabId: tab.id,
                businessProfileId: business.id,
                businessName: business.businessName,
                billOwnerId: bill.ownerId,
                payerId,
                payments: settledAll.map((s) => ({ shareOwnerId: s.share.userId, amount: money(s.share.amountGhs), paymentId: s.payment.id })),
                fullyPaid: last.fullyPaid,
                billTotal: money(bill.totalGhs),
                participantIds: participants.map((p) => p.userId),
                cards: settledAll.flatMap((s) => s.cards),
                paymentId: last.payment.id,
                paidRest: true,
            },
        };
    });
}

function restResponse(receipts, { alreadyPaid }) {
    const amount = receipts.reduce((a, r) => a.plus(D(r.amountGhs)), new Prisma.Decimal(0));
    return {
        success: true,
        alreadyPaid,
        amountGhs: money(amount),
        // The last receipt carries the bill as it stands (paid in full).
        receipt: receipts[receipts.length - 1] || null,
        receipts,
    };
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
        select: { id: true, businessName: true, isTesting: true, logoUrl: true },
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
        business: business ? { id: business.id, businessName: business.businessName, logoUrl: business.logoUrl || null, ...testingTag(business) } : null,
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

        const synced = await syncBill(tx, tab);
        const bill = synced.bill;
        const share = shareId
            ? bill.shares.find((s) => s.id === shareId)
            : bill.shares.find((s) => s.userId === requesterId);
        if (!share) throw fail(409, 'NO_SHARE', 'You have no part of this bill to send.');
        if (share.userId !== requesterId) throw fail(403, 'NOT_YOUR_SHARE', 'You can only send your own part of the bill.');
        if (share.status !== 'UNPAID') throw fail(409, 'SHARE_ALREADY_PAID', 'This part of the bill has already been paid.');

        const friendship = await areFriends(tx, requesterId, friendId);
        if (!friendship) throw fail(403, 'NOT_FRIENDS', 'You can only send a bill to a friend on Azaman.');
        if (await userBlocks.isBlockedBetween(tx, requesterId, friendId)) throw fail(403, userBlocks.REFUSAL.code, userBlocks.REFUSAL.message);
        const business = await tx.businessProfile.findUnique({
            where: { id: bill.businessProfileId },
            select: { id: true, userId: true, businessName: true, isTesting: true, logoUrl: true },
        });
        if (business.userId === friendId) throw fail(409, 'FRIEND_OWNS_BUSINESS', 'This friend owns the restaurant and cannot pay it from their wallet.');

        // One card out per share: a new friend replaces the old card.
        const replaced = [...synced.cancelled, ...await endPendingRequests(tx, { shareIds: [share.id], status: 'CANCELLED' })];

        const requester = await tx.user.findUnique({ where: { id: requesterId }, select: { id: true, username: true, displayName: true, profilePictureUrl: true } });
        const table = tab.tableId ? await tx.businessTable.findUnique({ where: { id: tab.tableId }, select: { label: true } }) : null;
        const wholeBill = D(share.amountGhs).eq(D(bill.totalGhs)) && share.userId === bill.ownerId;
        const amountText = cedis(share.amountGhs);
        const content = wholeBill
            ? `${personName(requester)} asked you to pay their bill at ${business.businessName} — ${amountText}`
            : `${personName(requester)} asked you to pay their part of the bill at ${business.businessName} — ${amountText}`;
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
                    requesterName: personName(requester),
                    wholeBill,
                    status: 'PENDING',
                },
            },
            include: { sender: { select: { id: true, username: true, displayName: true, profilePictureUrl: true } } },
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
            notify: { friendId, requesterName: personName(requester), businessName: business.businessName, amountText, friendshipId: friendship.id, wholeBill },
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
    const business = await prisma.businessProfile.findUnique({ where: { id: bill.businessProfileId }, select: { id: true, businessName: true, isTesting: true, logoUrl: true } });
    const tab = bill.subjectType === SUBJECT_DINE_IN_TAB
        ? await prisma.dineInTab.findUnique({ where: { id: bill.subjectId }, select: { status: true, table: { select: { label: true } } } })
        : null;
    const payment = await prisma.sharedBillPayment.findUnique({ where: { shareId: r.shareId } });
    const users = await usersById(prisma, [r.requesterId, r.payerId, payment?.payerId]);
    const total = D(bill.totalGhs);
    const paid = D(bill.paidGhs);
    return {
        ...requestView(r, users),
        wholeBill: Boolean(share) && D(share.amountGhs).eq(D(bill.totalGhs)) && share.userId === bill.ownerId,
        canPay: r.status === 'PENDING' && r.payerId === userId,
        business: { id: business.id, businessName: business.businessName, logoUrl: business.logoUrl || null, ...testingTag(business) },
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
 * people on a bill cannot change after money has moved. An even or custom
 * split goes back to by-item and cards out for it are cancelled. The guest's
 * lines stay on the tab and are shared by the table.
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
        let splitReset = false;
        if (billRow) {
            const bill = await lockBill(tx, billRow.id);
            if (D(bill.paidGhs).gt(0)) throw fail(409, 'BILL_HAS_PAYMENTS', 'Someone has already paid, so the people on this bill cannot change.');
            // An even or custom split named this person: back to "what each
            // person ordered", which needs no one to decide anything.
            if (!['BY_ITEM', 'WHOLE'].includes(bill.splitMode)) {
                splitReset = true;
                cancelled = await endPendingRequests(tx, { billId: bill.id, status: 'CANCELLED' });
                await tx.sharedBill.update({ where: { id: bill.id }, data: { splitMode: 'BY_ITEM' } });
            }
        }
        await tx.dineInTabGuest.update({
            where: { id: guest.id },
            data: { status: self ? 'LEFT' : 'REMOVED', endedAt: new Date(), endedBy: actorId },
        });
        if (billRow && tab.status === 'FINALIZED') cancelled.push(...(await syncBill(tx, tab)).cancelled);
        const people = await tabParticipants(tx, tab);
        return {
            tabId: tab.id,
            hostId: tab.customerId,
            guestId,
            status: self ? 'LEFT' : 'REMOVED',
            cancelled,
            splitReset,
            participantIds: people.map((p) => p.userId),
        };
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
        // A room bill (a hotel stay's tab) is not a table of theirs.
        where: { businessProfileId, customerId, status: 'OPEN', reservationId: null },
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
    const payments = notify.payments || [];
    const users = await usersById(prisma, [notify.payerId, ...payments.map((p) => p.shareOwnerId)]);
    const payerName = personName(users.get(notify.payerId), 'A friend');
    for (const id of notify.participantIds) io?.to(`user_${id}`).emit('shared_bill_updated', { tabId: notify.tabId, paymentId: notify.paymentId, fullyPaid: notify.fullyPaid });
    for (const card of notify.cards || []) {
        for (const id of [card.requesterId, card.payerId]) {
            io?.to(`user_${id}`).emit('shared_bill_request_updated', { requestId: card.id, status: card.status, messageId: card.messageId, friendshipId: card.friendshipId });
        }
    }
    // Everyone whose part someone else paid is told, with the amount.
    for (const p of payments) {
        if (p.shareOwnerId === notify.payerId || !notifier) continue;
        await notifySafely(() => notifier.sendNotification({
            userId: p.shareOwnerId,
            actorId: notify.payerId,
            title: notify.paidRest ? `${payerName} paid the rest of the bill` : `${payerName} paid your bill`,
            body: `${payerName} paid GH₵ ${p.amount} at ${notify.businessName} for you.`,
            category: 'MONEY',
            actionPayload: { route: `/business-market/dine-in/${notify.tabId}`, action: 'OPEN_SHARED_BILL', tabId: notify.tabId, paymentId: p.paymentId },
        }));
    }
    const ownerTold = notify.billOwnerId === notify.payerId || payments.some((p) => p.shareOwnerId === notify.billOwnerId);
    if (notify.fullyPaid && !ownerTold && notifier) {
        await notifySafely(() => notifier.sendNotification({
            userId: notify.billOwnerId,
            title: 'Your table\'s bill is paid',
            body: `The bill at ${notify.businessName} (GH₵ ${notify.billTotal}) is fully paid.`,
            category: 'MONEY',
            actionPayload: { route: `/business-market/dine-in/${notify.tabId}`, action: 'OPEN_SHARED_BILL', tabId: notify.tabId },
        }));
    }
    if (notify.fullyPaid) {
        await require('./ownerActivity').activity(prisma, 'dineInTab', notify.tabId);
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

const SPLIT_WORDS = Object.freeze({
    BY_ITEM: 'by what each person ordered',
    EVEN: 'evenly',
    CUSTOM: 'into set amounts',
});

/** Live refresh for everyone at the table, and the cards a change cancelled. */
function emitBillChanged(io, { tabId, participantIds = [], cancelled = [] }) {
    for (const id of participantIds) io?.to(`user_${id}`).emit('shared_bill_updated', { tabId });
    for (const card of cancelled) {
        for (const id of [card.requesterId, card.payerId]) {
            io?.to(`user_${id}`).emit('shared_bill_request_updated', { requestId: card.id, status: card.status, messageId: card.messageId, friendshipId: card.friendshipId });
        }
    }
}

/** The host changed how the bill is split: everyone else at the table is told. */
async function announceSplitChanged(prisma, io, { changed, people, cancelled }) {
    emitBillChanged(io, { tabId: changed.tabId, participantIds: people.map((p) => p.userId), cancelled });
    if (changed.from === changed.to) return;
    const notifier = getNotifier(prisma, io);
    if (!notifier) return;
    const users = await usersById(prisma, [changed.actorId]);
    const name = personName(users.get(changed.actorId), 'The host');
    for (const p of people) {
        if (p.userId === changed.actorId) continue;
        await notifySafely(() => notifier.sendNotification({
            userId: p.userId,
            title: `${name} changed the split`,
            body: `The bill${changed.businessName ? ` at ${changed.businessName}` : ''} is now split ${SPLIT_WORDS[changed.to] || 'differently'}. Open it to see your part.`,
            category: 'MONEY',
            actionPayload: { route: `/business-market/dine-in/${changed.tabId}`, action: 'OPEN_SHARED_BILL', tabId: changed.tabId },
        }));
    }
}

async function announceRequest(prisma, io, outcome) {
    const { message, notify, replaced } = outcome;
    await addTeamBadges(prisma, [message.sender]);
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
            actorId: request.payer.id,
            title: `${personName(request.payer, 'Your friend')} declined your bill`,
            body: `They will not pay GH₵ ${request.amountGhs}. You can pay it yourself or ask someone else.`,
            category: 'MONEY',
            actionPayload: { route: `/friends/chat/${request.friendshipId}`, action: 'OPEN_SHARED_BILL_REQUEST', payRequestId: request.id },
        }));
    }
}

async function announceGuestJoined(prisma, io, { tabId, hostId, guestId }) {
    const users = await usersById(prisma, [guestId]);
    const name = personName(users.get(guestId), 'Someone');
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
    emitBillChanged(io, { tabId: outcome.tabId, participantIds: outcome.participantIds || [outcome.hostId], cancelled: outcome.cancelled || [] });
    io?.to(`user_${outcome.guestId}`).emit('dine_in_guest_removed', { tabId: outcome.tabId, status: outcome.status });
}

module.exports = {
    tabTotals, lockBill, paidByShares, settleShareOutside,
    SUBJECT_DINE_IN_TAB,
    SPLIT_MODES,
    LINE_ACTIONS,
    isEnabled,
    assertEnabled,
    splitEven,
    allocateProportional,
    computeShares,
    byItemParts,
    lineOwners,
    getDineInBill,
    buildDineInView,
    paidPartsByLine,
    setDineInSplit,
    setLineSplit,
    payShare,
    payMyShare,
    payRest,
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
    announceSplitChanged,
    emitBillChanged,
};
