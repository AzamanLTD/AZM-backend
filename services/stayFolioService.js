// services/stayFolioService.js
// =============================================================================
// THE ROOM BILL (2026-12-08)
//
// A checked-in stay runs ONE bill. It is not a new kind of bill: it is a
// cedi dine-in tab tied to the stay (DineInTab.reservationId), so everything
// a restaurant table already has works on it unchanged:
//
//   • the hotel's restaurant and till post to it (here, staff with
//     hotel.folio.post), and a restaurant table's tab can be moved onto it
//     ("charge to room");
//   • the guest orders room service from the hotel's menu onto it
//     (POST /api/dine-in/tabs/:tabId/customer-items: the kitchen gets the
//     ticket, labelled with the room);
//   • the guest sees it live (GET /api/stays/:reservationId/bill, and the
//     dine-in socket events the tab already sends);
//   • at checkout the desk brings the bill (finalize) and the guests pay it
//     through the shared bill (services/sharedBillService: split it, pay
//     your part, ask a friend to pay), or the desk settles it in cash;
//   • checkout is refused while the bill is open (ROOM_BILL_OPEN,
//     services/reservationLifecycleService).
//
// The person who booked is the bill's host (the tab's customer). They can add
// their companions (Azaman friends) to it; a companion can order on it, see
// it and pay their part, as a guest at a table can.
//
// A stay that is not paid yet carries its nights on the bill as its first
// line, in cedis, when the stay is priced in cedis, less a deposit the desk
// took. A stay paid already does not: in the app, or to the hotel directly
// and confirmed there (metadata.directPayment). Paid to the hotel after the
// bill was opened, the nights come off it again (takeNightsOff). While a proof
// of that payment waits for an answer, the bill is not brought or settled.
//
// Money is cedis only, to the pesewa. Behind GlobalSettings.stayFolioEnabled
// (off): no room bill is opened, nothing is posted, nothing is held.
// =============================================================================
'use strict';

const { Prisma } = require('@prisma/client');
const { commitOperation } = require('../middleware/idempotency');
const sharedBills = require('./sharedBillService');
const { isTestingBusiness } = require('./testingBusiness');
const saleTax = require('./businessOS/saleTax');
const userBlocks = require('./userBlockService');
const { confirmedGhsPesewas, customGhsPesewas, ghsLineData } = require('./dineInTabMutationService');

const fail = (httpStatus, code, message, extra = {}) =>
    Object.assign(new Error(message), { statusCode: httpStatus, httpStatus, code, ...extra });

const D = (v) => (v instanceof Prisma.Decimal ? v : new Prisma.Decimal(String(v ?? 0)));
const money = (v) => D(v).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP).toFixed(2);

/** A bill still being run up or waiting to be paid. */
const OPEN_STATES = Object.freeze(['OPEN', 'FINALIZED']);
/** An escrow that paid the stay in the app (held, or paid to the hotel). */
const PAID_IN_APP = Object.freeze(['FUNDED', 'IN_PROGRESS', 'PENDING_SETTLEMENT', 'SETTLED', 'RELEASED']);

/**
 * May this hotel run a room bill: when the switch is on, and always in one of
 * Azaman's own testing hotels, which takes no money (middleware/testingBusinessMoney).
 */
async function isEnabled(client, businessProfileId = null) {
    if (!client?.globalSettings || typeof client.globalSettings.findUnique !== 'function') return false;
    const settings = await client.globalSettings.findUnique({ where: { id: 1 }, select: { stayFolioEnabled: true } });
    if (settings?.stayFolioEnabled === true) return true;
    if (!businessProfileId || typeof client.businessProfile?.findUnique !== 'function') return false;
    return isTestingBusiness(client, businessProfileId).catch(() => false);
}

/** The same, for a caller that knows the stay and not yet the hotel. */
async function isEnabledForStay(client, reservationId) {
    if (await isEnabled(client)) return true;
    if (typeof reservationId !== 'string' || typeof client?.reservation?.findUnique !== 'function') return false;
    const stay = await client.reservation.findUnique({ where: { id: reservationId }, select: { businessProfileId: true } });
    return Boolean(stay) && isEnabled(client, stay.businessProfileId);
}

const notSwitchedOn = () => fail(403, 'STAY_FOLIO_DISABLED', 'Room bills are not switched on yet.');

async function assertEnabled(client, businessProfileId) {
    if (!(await isEnabled(client, businessProfileId))) {
        throw notSwitchedOn();
    }
}

const nightsOf = (r) => {
    if (!r.startDatetime || !r.endDatetime) return 0;
    const a = new Date(r.startDatetime);
    const b = new Date(r.endDatetime);
    const day = (d) => Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
    return Math.max(0, Math.round((day(b) - day(a)) / 86400000));
};

/** The stay with what the bill needs: its room, escrow and business. */
async function loadStay(client, reservationId) {
    const reservation = await client.reservation.findUnique({
        where: { id: String(reservationId || '') },
        include: { escrow: { select: { status: true } } },
    });
    if (!reservation) return null;
    const room = reservation.serviceItemId
        ? await client.hotelRoom.findFirst({
            where: { id: reservation.serviceItemId, businessProfileId: reservation.businessProfileId },
            select: { id: true, roomNumber: true, floor: true, locationId: true },
        })
        : null;
    return { reservation, room };
}

const _obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});

/** What is left to pay of the nights: the price less the deposit. Null when the stay has no cedi price. */
function nightsOwed(reservation) {
    if (reservation.currency !== 'GHS' || reservation.amountGhs == null) return null;
    const owed = D(reservation.amountGhs).minus(D(reservation.depositGhs));
    return owed.gt(0) ? owed : new Prisma.Decimal(0);
}

/** What the stay was sold as, on its bill: "2 nights" or "Day stay". */
const soldAs = (reservation) => {
    if (reservation.dayStay) return 'Day stay';
    const nights = nightsOf(reservation);
    return `${nights} ${nights === 1 ? 'night' : 'nights'}`;
};

const roomLabel = (room) => (room?.roomNumber ? `Room ${room.roomNumber}` : 'Your room');

// There may be no tab yet. Serialize first use and checkout on the stay,
// then reload its room, payer and charges from the committed reservation.
async function lockBillStay(tx, original) {
    await tx.$queryRaw`SELECT id FROM "Reservation"
        WHERE id = ${original.id} AND "businessProfileId" = ${original.businessProfileId} FOR UPDATE`;
    const stay = await loadStay(tx, original.id);
    if (!stay || stay.reservation.businessProfileId !== original.businessProfileId ||
        stay.reservation.customerId !== original.customerId) {
        throw fail(404, 'RESERVATION_NOT_FOUND', 'Stay not found.');
    }
    return stay;
}

async function ensureRoomBill(tx, { reservation, actorId = null }) {
    const stay = await lockBillStay(tx, reservation);
    if (stay.reservation.serviceItemId !== reservation.serviceItemId) {
        throw fail(409, 'STAY_CHANGED', 'The room changed. Review the stay again.');
    }
    return openLockedRoomBill(tx, { ...stay, actorId });
}

/**
 * Inside the caller's transaction: the stay's room bill, opened on first use
 * for a checked-in stay. A stay paid at the hotel and priced in cedis gets
 * its nights as the first line. `actorId` is who opened it (staff), or the
 * guest; a line needs an author, so the hotel's owner is used when no staff
 * member is involved.
 */
async function openLockedRoomBill(tx, { reservation, room, actorId = null }) {
    if (reservation.status !== 'CHECKED_IN') {
        throw fail(409, 'STAY_NOT_CHECKED_IN', 'The room bill opens when the guest checks in.');
    }
    const existing = await tx.dineInTab.findUnique({ where: { reservationId: reservation.id } });
    if (existing) return existing;
    const tab = await tx.dineInTab.create({
        data: {
            businessProfileId: reservation.businessProfileId,
            locationId: room?.locationId || null,
            customerId: reservation.customerId,
            guestLabel: roomLabel(room),
            status: 'OPEN',
            currency: 'GHS',
            reservationId: reservation.id,
        },
    });

    const paid = (reservation.escrow && PAID_IN_APP.includes(reservation.escrow.status))
        || Boolean(_obj(_obj(reservation.metadata).directPayment).at);
    const owed = nightsOwed(reservation);
    if (!paid && owed && owed.gt(0)) {
        const deposit = D(reservation.depositGhs);
        let author = actorId;
        if (author == null) {
            const business = await tx.businessProfile.findUnique({
                where: { id: reservation.businessProfileId },
                select: { userId: true },
            });
            author = business?.userId ?? reservation.customerId;
        }
        const pesewas = BigInt(owed.times(100).toFixed(0));
        await tx.dineInTabItem.create({
            data: {
                dineInTabId: tab.id,
                productId: null,
                name: `${roomLabel(room)} · ${soldAs(reservation)}${deposit.gt(0) ? `, less the GH₵ ${money(deposit)} deposit` : ''}`.slice(0, 200),
                quantity: 1,
                ...ghsLineData(pesewas, 1),
                addedBy: author,
            },
        });
    }
    // Early check-in the guest asked for before arriving, at the hotel's
    // price then (services/stayRequestService): it goes on the bill now.
    const meta = reservation.metadata && typeof reservation.metadata === 'object' ? reservation.metadata : {};
    const early = meta.earlyCheckIn;
    if (early && early.status === 'REQUESTED' && typeof early.priceGhs === 'string' && D(early.priceGhs).gt(0)) {
        const business = await tx.businessProfile.findUnique({
            where: { id: reservation.businessProfileId },
            select: { userId: true },
        });
        await tx.dineInTabItem.create({
            data: {
                dineInTabId: tab.id,
                productId: null,
                name: `Early check-in from ${early.from}`.slice(0, 200),
                quantity: 1,
                ...ghsLineData(BigInt(D(early.priceGhs).times(100).toFixed(0)), 1),
                addedBy: actorId ?? business?.userId ?? reservation.customerId,
            },
        });
        await tx.reservation.update({
            where: { id: reservation.id },
            data: { metadata: { ...meta, earlyCheckIn: { ...early, status: 'POSTED', postedAt: new Date().toISOString() } } },
        });
    }
    return tab;
}

/** The first line ensureRoomBill writes: "Room 12 · 2 nights" or "Room 12 · Day stay". Not "2 more nights". */
const NIGHTS_LINE = / · (\d+ nights?|Day stay)(,|$)/;

/** The stay's bill when its nights are on it: { tab, item }, or null. */
async function nightsOnBill(client, reservationId) {
    // Older unit adapters have no such table.
    if (typeof client?.dineInTab?.findUnique !== 'function') return null;
    const tab = await client.dineInTab.findUnique({ where: { reservationId }, select: { id: true, status: true, customerId: true } });
    if (!tab || tab.status === 'CANCELLED') return null;
    const lines = await client.dineInTabItem.findMany({ where: { dineInTabId: tab.id, productId: null }, orderBy: { addedAt: 'asc' }, select: { id: true, name: true } });
    const item = lines.find((line) => NIGHTS_LINE.test(line.name));
    return item ? { tab, item } : null;
}

/**
 * Inside the transaction that records that the stay was paid to the hotel: the
 * nights come off a bill that is still being run up. False when the bill has
 * been brought or settled with them on it: then they are paid there.
 */
async function takeNightsOff(tx, reservationId) {
    const on = await nightsOnBill(tx, reservationId);
    if (!on) return true;
    await sharedBills.lockTabRow(tx, on.tab.id);
    const still = await tx.dineInTab.findUnique({ where: { id: on.tab.id }, select: { status: true } });
    if (still.status !== 'OPEN') return false;
    await tx.dineInTabItem.delete({ where: { id: on.item.id } });
    return true;
}

/** Bringing or settling a bill with the nights on it waits for a proof that they were paid directly. */
async function assertNightsNotBeingChecked(client, reservationId) {
    if (typeof client?.outsidePayment?.findUnique !== 'function' || !(await nightsOnBill(client, reservationId))) return;
    if (await require('./outsidePayments/record').keepsBooking(client, 'STAY', reservationId)) {
        throw fail(409, 'PAYMENT_BEING_CHECKED', 'The guest sent proof that they paid for the stay. Answer that first, then bring the bill.');
    }
}

/** Subtotal, tax (the business's default presets, as at the till) and total. */
async function totalsOf(client, tab, items) {
    // A reviewed room bill keeps its tax through direct payment and receipt
    // history. Older finalized rows without a stored tax use the legacy calculation.
    if (tab.status === 'PAID' || (['FINALIZED', 'CLOSED'].includes(tab.status) && tab.taxTotalGhs != null)) {
        if (tab.currency !== 'GHS' || tab.subtotalGhs == null || tab.taxTotalGhs == null || tab.grandTotalGhs == null) return null;
        return {
            subtotalGhs: money(tab.subtotalGhs),
            taxTotalGhs: money(tab.taxTotalGhs),
            tipGhs: tab.tipGhs == null ? null : money(tab.tipGhs),
            totalGhs: money(tab.grandTotalGhs),
        };
    }
    const unpriced = items.filter((i) => i.lineTotalGhs == null);
    if (unpriced.length) return null;
    const subtotal = items.reduce((sum, i) => sum.plus(D(i.lineTotalGhs)), new Prisma.Decimal(0));
    const tax = await saleTax.computeDefaultSaleTax(client, tab.businessProfileId, subtotal, 'GHS');
    const taxTotal = D(tax.taxTotal).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
    return {
        subtotalGhs: money(subtotal),
        taxTotalGhs: money(taxTotal),
        totalGhs: money(subtotal.plus(taxTotal)),
    };
}

async function billView(client, { reservation, room, tab }) {
    const base = {
        reservationId: reservation.id,
        reservationStatus: reservation.status,
        room: room ? { id: room.id, roomNumber: room.roomNumber, floor: room.floor ?? null } : null,
        label: roomLabel(room),
    };
    if (!tab) return { ...base, status: 'NONE', tabId: null, items: [], totals: null, settled: false };
    const items = await client.dineInTabItem.findMany({
        where: { dineInTabId: tab.id },
        orderBy: { addedAt: 'asc' },
    });
    const guests = client.dineInTabGuest
        ? await client.dineInTabGuest.findMany({ where: { dineInTabId: tab.id, status: 'ACTIVE' }, select: { userId: true } })
        : [];
    const people = [tab.customerId, ...guests.map((g) => g.userId)].filter((id) => id != null);
    const users = people.length || items.length
        ? await client.user.findMany({
            where: { id: { in: [...new Set([...people, ...items.map((i) => i.addedBy)])] } },
            select: { id: true, username: true, displayName: true, profilePictureUrl: true },
        })
        : [];
    const byId = new Map(users.map((u) => [u.id, u]));
    const person = (id) => (id == null ? null : {
        id,
        username: byId.get(id)?.username || null,
        displayName: byId.get(id)?.displayName || null,
        profilePictureUrl: byId.get(id)?.profilePictureUrl || null,
    });
    const peopleSet = new Set(people);
    const totals = await totalsOf(client, tab, items);
    return {
        ...base,
        tabId: tab.id,
        status: tab.status,
        // Paid in full (in the app: CLOSED; in cash at the desk: PAID).
        settled: !OPEN_STATES.includes(tab.status),
        paymentMethod: tab.paymentMethod || null,
        host: person(tab.customerId),
        companions: guests.map((g) => person(g.userId)),
        items: items.map((i) => ({
            id: i.id,
            name: i.name,
            quantity: i.quantity,
            unitPriceGhs: i.unitPriceGhs != null ? money(i.unitPriceGhs) : null,
            lineTotalGhs: i.lineTotalGhs != null ? money(i.lineTotalGhs) : null,
            addedAt: i.addedAt,
            // A guest's own order (room service); otherwise the hotel posted it.
            orderedBy: peopleSet.has(i.addedBy) ? person(i.addedBy) : null,
            postedByHotel: !peopleSet.has(i.addedBy),
        })),
        totals,
    };
}

/** Is `userId` the stay's guest, or a companion on its room bill? */
async function guestRole(client, reservation, tab, userId) {
    if (reservation.customerId === userId) return 'HOST';
    if (tab && (await sharedBills.isActiveGuest(client, tab.id, userId))) return 'GUEST';
    return null;
}

/**
 * GET /api/stays/:reservationId/bill — the guest's live room bill. Opens it
 * for a checked-in stay that has none yet; before check-in (or with the
 * switch off) answers status NONE, so the app shows nothing.
 */
async function getGuestBill(prisma, { reservationId, userId }) {
    const stay = await loadStay(prisma, reservationId);
    if (!stay) throw fail(404, 'RESERVATION_NOT_FOUND', 'Stay not found.');
    return guestView(prisma, stay, userId, false);
}

async function guestView(prisma, stay, userId, locked) {
    let tab = await prisma.dineInTab.findUnique({ where: { reservationId: stay.reservation.id } });
    const role = await guestRole(prisma, stay.reservation, tab, userId);
    if (!role) throw fail(404, 'RESERVATION_NOT_FOUND', 'Stay not found.');
    const enabled = await isEnabled(prisma, stay.reservation.businessProfileId);
    if (!tab && enabled && stay.reservation.status === 'CHECKED_IN') {
        // Existing bills stay read-only. Only the first read needs the stay
        // lock, under which we recheck access and the latest check-in state.
        if (!locked) return prisma.$transaction(async tx =>
            guestView(tx, await lockBillStay(tx, stay.reservation), userId, true));
        tab = await openLockedRoomBill(prisma, stay);
    }
    const view = await billView(prisma, { ...stay, tab });
    return {
        ...view,
        enabled,
        viewer: {
            role,
            // The host adds companions while the bill is being run up.
            canAddCompanion: role === 'HOST' && view.status === 'OPEN',
            // Room service from the hotel's menu goes on an open bill.
            canOrder: view.status === 'OPEN',
            // Once the desk brings the bill, it is paid through the shared bill.
            canPay: view.status === 'FINALIZED',
        },
    };
}

/**
 * POST /api/stays/:reservationId/companions { userId } — the person who
 * booked adds an Azaman friend staying with them to the room bill: they can
 * then order on it, see it and pay their part.
 */
async function addCompanion(prisma, { reservationId, hostId, companionId }) {
    if (!(await isEnabledForStay(prisma, reservationId))) throw notSwitchedOn();
    const friendId = Number(companionId);
    if (!Number.isInteger(friendId) || friendId <= 0) throw fail(400, 'INVALID_INPUT', 'Say who is staying with you.');
    if (friendId === hostId) throw fail(400, 'INVALID_INPUT', 'You are already on this bill.');
    return prisma.$transaction(async (tx) => {
        const stay = await loadStay(tx, reservationId);
        if (!stay || stay.reservation.customerId !== hostId) throw fail(404, 'RESERVATION_NOT_FOUND', 'Stay not found.');
        const tab = await ensureRoomBill(tx, stay);
        await sharedBills.lockTabRow(tx, tab.id);
        const locked = await tx.dineInTab.findUnique({ where: { id: tab.id } });
        if (locked.status !== 'OPEN') throw fail(409, 'BILL_CLOSED', 'The bill has been brought; companions are added before that.');
        const friendship = await tx.friendship.findFirst({
            where: {
                status: 'ACCEPTED',
                OR: [{ requesterId: hostId, addresseeId: friendId }, { requesterId: friendId, addresseeId: hostId }],
            },
            select: { id: true },
        });
        if (!friendship) throw fail(403, 'NOT_FRIENDS', 'You can add Azaman friends only.');
        if (await userBlocks.isBlockedBetween(tx, hostId, friendId)) throw fail(403, userBlocks.REFUSAL.code, userBlocks.REFUSAL.message);
        const existing = await tx.dineInTabGuest.findUnique({
            where: { dineInTabId_userId: { dineInTabId: tab.id, userId: friendId } },
        });
        if (existing) {
            await tx.dineInTabGuest.update({
                where: { id: existing.id },
                data: { status: 'ACTIVE', endedAt: null, endedBy: null },
            });
        } else {
            await tx.dineInTabGuest.create({ data: { dineInTabId: tab.id, userId: friendId } });
        }
        return billView(tx, { ...stay, tab: locked });
    });
}

// ── The hotel's side ─────────────────────────────────────────────────────────

async function staffStay(client, { reservationId, businessProfileId }) {
    const stay = await loadStay(client, reservationId);
    if (!stay || !businessProfileId || stay.reservation.businessProfileId !== businessProfileId) {
        throw fail(404, 'RESERVATION_NOT_FOUND', 'Stay not found.');
    }
    return stay;
}

// The tab records what happened at the desk. Independently match the income
// entry, without returning ledger metadata, keys or other hotel transactions.
async function cashRecord(client, tab) {
    if (tab?.status !== 'PAID' || tab.paymentMethod !== 'CASH' || tab.currency !== 'GHS') return null;
    const { businessProfileId } = tab;
    const entries = await client.businessLedgerEntry.findMany({
        where: { businessProfileId, sourceType: 'DINE_IN_CASH', sourceId: tab.id, type: 'INCOME', reversalOfId: null },
        select: { id: true, currency: true, amountGhs: true },
        take: 2,
    });
    const total = tab.grandTotalGhs == null ? null : D(tab.grandTotalGhs);
    const cash = tab.cashReceived == null ? null : D(tab.cashReceived);
    const exactCash = cash && cash.dp() <= 2 && total && cash.gte(total);
    let match;
    if (!entries.length) match = 'MISSING';
    else if (entries.length > 1) match = 'DUPLICATE';
    else if (await client.businessLedgerEntry.findFirst({
        where: { businessProfileId, reversalOfId: entries[0].id }, select: { id: true },
    })) match = 'REVERSED';
    else if (entries[0].currency !== 'GHS' || entries[0].amountGhs == null || !total?.eq(entries[0].amountGhs)) match = 'MISMATCH';
    else match = 'MATCHED';
    return {
        match, currency: 'GHS', paidAt: tab.closedAt,
        receiptId: entries.length === 1 ? entries[0].id : null,
        amountGhs: total ? money(total) : null,
        receivedGhs: exactCash ? money(cash) : null,
        changeGhs: exactCash ? money(cash.minus(total)) : null,
    };
}

/** GET /api/business-os/hotel/stays/:reservationId/bill (hotel.folio.view). */
async function getStaffBill(prisma, { reservationId, businessProfileId, includeCashRecord = false }) {
    const stay = await staffStay(prisma, { reservationId, businessProfileId });
    const tab = await prisma.dineInTab.findUnique({ where: { reservationId: stay.reservation.id } });
    if (tab && tab.businessProfileId !== businessProfileId) throw fail(404, 'ROOM_BILL_NOT_FOUND', 'Room bill not found.');
    return {
        ...(await billView(prisma, { ...stay, tab })),
        enabled: await isEnabled(prisma, businessProfileId),
        canOpenBill: !tab && stay.reservation.status === 'CHECKED_IN' && !!stay.room,
        ...(includeCashRecord ? { businessProfileId, reviewedCash: true, reviewedCharges: true, cashRecord: await cashRecord(prisma, tab) } : {}),
    };
}

// A traveller without an account cannot open a bill from the guest app.
// Opening at the desk uses the same nightly rates and deposit deductions.
async function openStaffBill(prisma, { reservationId, businessProfileId, actorId, roomId }) {
    return prisma.$transaction(async (tx) => {
        await assertEnabled(tx, businessProfileId);
        await tx.$queryRaw`SELECT id FROM "Reservation"
            WHERE id = ${reservationId} AND "businessProfileId" = ${businessProfileId} FOR UPDATE`;
        const stay = await staffStay(tx, { reservationId, businessProfileId });
        if (stay.reservation.status !== 'CHECKED_IN' || !roomId || stay.room?.id !== roomId) {
            throw fail(409, 'STAY_CHANGED', 'The stay changed. Check the front desk again.');
        }
        const existing = await tx.dineInTab.findUnique({ where: { reservationId } });
        if (existing) return { tabId: existing.id, opened: false };
        const tab = await openLockedRoomBill(tx, { ...stay, actorId });
        return { tabId: tab.id, opened: true };
    });
}

/**
 * POST /api/business-os/hotel/stays/:reservationId/charges (hotel.folio.post)
 * { productId } (the menu's confirmed cedi price) or { name, priceGhs }, and
 * quantity. Posts a line to the open room bill (opening it for a checked-in
 * stay). A posting is not a kitchen order: room service the guest orders
 * from the menu goes to the kitchen; what the hotel posts does not.
 */
async function postCharge(prisma, {
    reservationId, businessProfileId, actorId, productId = null, name = null, priceGhs = null, quantity = 1,
    review = null, financialOperation = null,
}) {
    await assertEnabled(prisma, businessProfileId);
    if (review && !financialOperation?.id) throw fail(503, 'IDEMPOTENCY_UNAVAILABLE', 'Unable to reserve this charge.');
    if (review && (productId || typeof name !== 'string' || !name.trim() || name.trim().length > 200
        || /[\x00-\x1f]/.test(name.trim()) || typeof priceGhs !== 'string' || !/^\d{1,9}\.\d{2}$/.test(priceGhs)
        || !Number.isInteger(quantity) || !Array.isArray(review.expectedItemIds)
        || !review.expectedItemIds.every((id) => typeof id === 'string' && id.length > 0)
        || typeof review.expectedRoomId !== 'string' || typeof review.expectedTabId !== 'string')) {
        throw fail(400, 'INVALID_INPUT', 'Check the charge and the room bill.');
    }
    const qty = Number(quantity);
    if (!Number.isInteger(qty) || qty < 1 || qty > 99) throw fail(400, 'INVALID_INPUT', 'Quantity must be a whole number from 1 to 99.');
    return prisma.$transaction(async (tx) => {
        if (review) {
            await tx.$queryRaw`SELECT id FROM "Reservation"
                WHERE id = ${reservationId} AND "businessProfileId" = ${businessProfileId} FOR UPDATE`;
        }
        const stay = await staffStay(tx, { reservationId, businessProfileId });
        const tab = review
            ? await tx.dineInTab.findUnique({ where: { reservationId } })
            : await ensureRoomBill(tx, { ...stay, actorId });
        if (review && (stay.reservation.status !== 'CHECKED_IN' || stay.room?.id !== review.expectedRoomId
            || !tab || tab.id !== review.expectedTabId || tab.businessProfileId !== businessProfileId)) {
            throw fail(409, 'STAY_CHANGED', 'The stay changed. Check the front desk again.');
        }
        await sharedBills.lockTabRow(tx, tab.id);
        const locked = await tx.dineInTab.findUnique({ where: { id: tab.id } });
        if (locked.status !== 'OPEN') throw fail(409, 'BILL_CLOSED', 'This room bill has been brought or settled.');
        if (review) {
            // A second operator may be looking at the same original bill. Even
            // with a different key they must review the changed lines first.
            const items = await tx.dineInTabItem.findMany({ where: { dineInTabId: locked.id } });
            const expected = new Set(review.expectedItemIds);
            const totals = await totalsOf(tx, locked, items);
            if (locked.reservationId !== reservationId || locked.businessProfileId !== businessProfileId
                || locked.currency !== 'GHS' || items.length !== review.expectedItemIds.length
                || items.some((item) => !expected.has(item.id)) || !totals
                || review.expectedTotalGhs !== (items.length ? totals.totalGhs : null)) {
                throw fail(409, 'BILL_TOTAL_CHANGED', 'The bill changed. Review it again before adding charges.');
            }
        }
        let lineName = name == null ? '' : String(name).trim();
        let unit;
        if (productId) {
            const product = await tx.businessProduct.findFirst({
                where: { id: String(productId), businessProfileId },
                select: { id: true, name: true },
            });
            if (!product) throw fail(404, 'PRODUCT_NOT_FOUND', 'That item is not on this business\'s menu.');
            lineName = product.name;
            try {
                unit = await confirmedGhsPesewas(tx, product.id);
            } catch (err) {
                throw fail(409, err.code || 'GHS_PRICE_UNAVAILABLE', err.message);
            }
        } else {
            if (!lineName) throw fail(400, 'INVALID_INPUT', 'Say what the charge is for.');
            try {
                unit = customGhsPesewas(priceGhs);
            } catch (err) {
                throw fail(400, 'INVALID_INPUT', err.message);
            }
        }
        const item = await tx.dineInTabItem.create({
            data: {
                dineInTabId: tab.id,
                productId: productId ? String(productId) : null,
                name: lineName.slice(0, 200),
                quantity: qty,
                ...ghsLineData(unit, qty),
                addedBy: actorId,
            },
        });
        const result = { item, tabId: tab.id, customerId: locked.customerId };
        if (review) {
            // The committed receipt contains only the line identity. The desk
            // reads the latest bill separately, even after a replay.
            result.receipt = { success: true, charge: { reservationId, roomId: stay.room.id, tabId: tab.id, itemId: item.id } };
            await commitOperation(tx, financialOperation, 201, result.receipt);
        }
        return result;
    });
}

/**
 * POST /api/business-os/hotel/stays/:reservationId/charge-table
 * (hotel.folio.post) { tabId } — a restaurant table's open tab is charged to
 * the room: its lines move onto the room bill and the table's tab closes
 * (paymentMethod ROOM). Only a cedi tab the bill has not been brought for,
 * at this business.
 */
async function chargeTableToRoom(prisma, { reservationId, businessProfileId, actorId, tabId }) {
    await assertEnabled(prisma, businessProfileId);
    return prisma.$transaction(async (tx) => {
        const stay = await staffStay(tx, { reservationId, businessProfileId });
        const room = await ensureRoomBill(tx, { ...stay, actorId });
        // Locks in one order (the table's tab, then the room bill).
        const [first, second] = [String(tabId || ''), room.id].sort();
        await sharedBills.lockTabRow(tx, first);
        await sharedBills.lockTabRow(tx, second);
        if (String(tabId || '') === room.id) throw fail(400, 'INVALID_INPUT', 'That is the room bill itself.');
        const source = await tx.dineInTab.findUnique({ where: { id: String(tabId || '') } });
        if (!source || source.businessProfileId !== businessProfileId || source.reservationId) {
            throw fail(404, 'TAB_NOT_FOUND', 'Tab not found.');
        }
        if (source.status !== 'OPEN') {
            throw fail(409, 'TAB_NOT_OPEN', 'Only a table whose bill has not been brought can be charged to a room.');
        }
        if (source.currency !== 'GHS') throw fail(409, 'BILL_NOT_IN_CEDIS', 'Only a cedi tab can be charged to a room.');
        const target = await tx.dineInTab.findUnique({ where: { id: room.id } });
        if (target.status !== 'OPEN') throw fail(409, 'BILL_CLOSED', 'This room bill has been brought or settled.');
        const moved = await tx.dineInTabItem.updateMany({
            where: { dineInTabId: source.id },
            data: { dineInTabId: room.id },
        });
        if (tx.dineInTabLineSplit) await tx.dineInTabLineSplit.deleteMany({ where: { dineInTabId: source.id } });
        await tx.dineInTab.update({
            where: { id: source.id },
            data: { status: 'CLOSED', closedAt: new Date(), paymentMethod: 'ROOM' },
        });
        return { moved: moved.count, tabId: room.id, fromTabId: source.id, customerId: target.customerId };
    });
}

/** The stay's room bill for its hotel, or 404 ROOM_BILL_NOT_FOUND. */
async function staffRoomBill(client, { reservationId, businessProfileId }) {
    const stay = await staffStay(client, { reservationId, businessProfileId });
    const tab = await client.dineInTab.findUnique({ where: { reservationId: stay.reservation.id } });
    if (!tab) throw fail(404, 'ROOM_BILL_NOT_FOUND', 'This stay has no room bill.');
    return { stay, tab };
}

function validateBillReview({ expectedRoomId, expectedTabId, expectedItemIds, expectedTotalGhs }) {
    const validId = (id) => typeof id === 'string' && id.length > 0 && id.trim() === id && id.length <= 190;
    if (!validId(expectedRoomId) || !validId(expectedTabId) || expectedTotalGhs == null
        || !Array.isArray(expectedItemIds) || !expectedItemIds.length || !expectedItemIds.every(validId)
        || new Set(expectedItemIds).size !== expectedItemIds.length) {
        throw fail(400, 'INVALID_INPUT', 'Review the room and all bill lines before continuing.');
    }
}

/**
 * POST /api/business-os/hotel/stays/:reservationId/finalize
 * (hotel.folio.settle) — the desk brings the bill: the room bill is
 * finalized exactly as a table's bill is (services/dineInTabService), and
 * the guest can report direct payment for the hotel to confirm.
 */
async function finalizeRoomBill(prisma, { reservationId, businessProfileId, actorId, io,
    expectedRoomId, expectedTabId, expectedItemIds, expectedTotalGhs }) {
    await assertEnabled(prisma, businessProfileId);
    // A legacy desk sends no review. A partial review must never silently opt out.
    const reviewed = [expectedRoomId, expectedTabId, expectedItemIds, expectedTotalGhs].some((x) => x !== undefined);
    if (reviewed) validateBillReview({ expectedRoomId, expectedTabId, expectedItemIds, expectedTotalGhs });
    const { tab } = await staffRoomBill(prisma, { reservationId, businessProfileId });
    if (tab.status !== 'OPEN') throw fail(409, 'BILL_CLOSED', 'This room bill has already been brought or settled.');
    await assertNightsNotBeingChecked(prisma, reservationId);
    const result = await require('./dineInTabService').finalizeTab(prisma, {
        // Recheck on every serializable attempt, including equal-price replacements.
        async verifyRoom(tx, current) {
            await assertEnabled(tx, businessProfileId);
            const stay = await staffStay(tx, { reservationId, businessProfileId });
            if (stay.reservation.status !== 'CHECKED_IN' || current.reservationId !== reservationId
                || (reviewed && stay.room?.id !== expectedRoomId)) {
                throw fail(409, 'STAY_CHANGED', 'The stay changed. Check the front desk again.');
            }
            const totals = current.currency === 'GHS' ? await totalsOf(tx, current, current.items) : null;
            if (!totals) throw fail(409, 'GHS_PRICE_UNAVAILABLE', 'Review all room charges in cedis before sending the bill.');
            if (!reviewed) return totals;
            const ids = new Set(expectedItemIds);
            if (current.id !== expectedTabId || current.items.length !== ids.size
                || current.items.some((item) => !ids.has(item.id))
                || totals.totalGhs !== expectedTotalGhs) {
                throw fail(409, 'BILL_CHANGED', 'The room bill changed. Review the latest bill before sending it.');
            }
            return totals;
        },
        tabId: tab.id,
        businessProfileId,
        userId: actorId,
        io,
    });
    return { tabId: tab.id, result };
}

/**
 * POST /api/business-os/hotel/stays/:reservationId/settle-cash
 * (hotel.folio.settle) { cashReceived, tipAmount, idempotencyKey } — the
 * guest pays the room bill in cash at the desk. The till's own cash close
 * (DineInCashCloseService) does it, in cedis: the bill must not have been
 * brought for payment in the app (OPEN), and it ends PAID.
 */
async function settleRoomBillCash(prisma, { reservationId, businessProfileId, actorId, cashReceived, tipAmount, idempotencyKey, expectedTotalGhs,
    expectedRoomId, expectedTabId, expectedItemIds }) {
    await assertEnabled(prisma, businessProfileId);
    // Older tills send only the total. Never silently downgrade a partial review.
    const reviewed = [expectedRoomId, expectedTabId, expectedItemIds].some((x) => x !== undefined);
    if (reviewed) validateBillReview({ expectedRoomId, expectedTabId, expectedItemIds, expectedTotalGhs });
    const { tab } = await staffRoomBill(prisma, { reservationId, businessProfileId });
    if (reviewed && tab.id !== expectedTabId) {
        throw fail(409, 'BILL_CHANGED', 'The room bill changed. Review it again.');
    }
    if (tab.status === 'OPEN') await assertNightsNotBeingChecked(prisma, reservationId);
    const { DineInCashCloseService } = require('./businessOS/dineInCashCloseService');
    const result = await new DineInCashCloseService(prisma).closeTab({
        businessProfileId,
        actorId,
        tabId: tab.id,
        cashReceived,
        tipAmount,
        roomReview: reviewed ? { reservationId, roomId: expectedRoomId, itemIds: [...expectedItemIds].sort() } : null,
        expectedTotalGhs,
        idempotencyKey,
        currency: 'GHS',
    });
    return { tabId: tab.id, result };
}

/**
 * Tells everyone on a room bill (the guest who booked and their companions)
 * that it changed, with the dine-in event the app already listens for.
 */
async function announceBillChange(prisma, io, { tabId, item = null }) {
    if (!io || !tabId) return;
    try {
        const tab = await prisma.dineInTab.findUnique({ where: { id: tabId }, select: { customerId: true } });
        const guests = prisma.dineInTabGuest
            ? await prisma.dineInTabGuest.findMany({ where: { dineInTabId: tabId, status: 'ACTIVE' }, select: { userId: true } })
            : [];
        const people = new Set([tab?.customerId, ...guests.map((g) => g.userId)].filter((id) => id != null));
        for (const id of people) io.to(`user_${id}`).emit('dine_in_item_added', { tabId, item });
    } catch (_) {
        // A missed live update is caught up by the next read of the bill.
    }
}

/**
 * Inside the checkout transaction: refuse while the room bill is open. A
 * room bill with nothing on it is closed here (there is nothing to pay). A
 * testing hotel is no different: its bill is settled at the desk or by the
 * guest, and written down as a test.
 */
async function assertSettledForCheckout(tx, reservationId) {
    if (!tx?.dineInTab || typeof tx.dineInTab.findUnique !== 'function') return;
    // Writers of room-service items lock their tab before posting. Check
    // emptiness only after any earlier write has committed or rolled back.
    const tab = typeof tx.$queryRaw === 'function'
        ? (await tx.$queryRaw`SELECT id, status::text AS status FROM "DineInTab"
            WHERE "reservationId" = ${reservationId} FOR UPDATE`)[0]
        : await tx.dineInTab.findUnique({ where: { reservationId }, select: { id: true, status: true } });
    if (!tab || !OPEN_STATES.includes(tab.status)) return;
    const count = await tx.dineInTabItem.count({ where: { dineInTabId: tab.id } });
    if (count === 0) {
        await tx.dineInTab.update({ where: { id: tab.id }, data: { status: 'CLOSED', closedAt: new Date() } });
        return;
    }
    throw fail(409, 'ROOM_BILL_OPEN', 'The room bill is not settled yet. Bring the bill, or settle it at the desk, before checking out.', {
        tabId: tab.id,
        billStatus: tab.status,
    });
}

module.exports = {
    OPEN_STATES,
    isEnabled, isEnabledForStay,
    assertEnabled,
    loadStay,
    ensureRoomBill,
    nightsOwed,
    nightsOnBill,
    assertNightsNotBeingChecked,
    takeNightsOff,
    getGuestBill,
    addCompanion,
    getStaffBill,
    openStaffBill,
    postCharge,
    chargeTableToRoom,
    finalizeRoomBill,
    settleRoomBillCash,
    announceBillChange,
    assertSettledForCheckout,
    roomLabel,
};
