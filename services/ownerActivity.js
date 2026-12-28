'use strict';

const { createHash } = require('node:crypto');
const { Prisma } = require('@prisma/client');
const { theApp } = require('./tellBusiness');

const vertical = { RETAIL: 'Shop', TECHNOLOGY: 'Shop', FOOD_BEVERAGE: 'Eat', FUEL: 'Fuel' };

// Never broadcast member activity to the general admin group. A deployment
// may pin a super admin by internal user ID. Otherwise require one active super admin.
async function recipient(db) {
    const pin = process.env.OWNER_ACTIVITY_USER_ID;
    if (pin && (!/^[1-9]\d{0,9}$/.test(pin) || Number(pin) > 2147483647)) return null;
    const rows = await db.$queryRaw`
        SELECT u.id FROM "User" u
        JOIN "AdminRoleAssignment" p ON p."userId" = u.id
        WHERE u.role = 'ADMIN' AND u."isDeleted" = false AND u."banStatus" = 'ACTIVE'
          AND p.role = 'SUPER_ADMIN'
          AND (${!pin} OR u.id = ${Number(pin || 0)})
        LIMIT 2`;
    return rows.length === 1 ? rows[0].id : null;
}

// An unpaid close has no payment method. ROOM transfers a charge to a
// hotel bill. A split tab closes only when its last share has settled.
function settledTab(row) {
    return row?.currency === 'GHS' && Number(row.grandTotalGhs) > 0 &&
        ((row.status === 'PAID' && ['CASH', 'MOMO', 'BANK'].includes(row.paymentMethod)) ||
         (row.status === 'CLOSED' && ['AZAMAN_BALANCE', 'SPLIT', 'CASH', 'MOMO', 'BANK'].includes(row.paymentMethod)));
}

// An operator can mark a seat paid directly or confirm a receipt. The
// business income book records both and also records reversals.
async function paidOutside(db, source, id, row) {
    if (!row.businessProfileId) return false;
    if (row.escrow && !['EXPIRED', 'REFUNDED'].includes(row.escrow.status)) return false;
    const stay = source === 'reservation';
    const owed = new Prisma.Decimal(row.amountGhs).minus(stay ? row.depositGhs ?? 0 : 0);
    if (!owed.gt(0)) return false;
    const kind = stay ? 'STAY' : 'SEAT';
    const proof = await db.outsidePayment.findUnique({
        where: { kind_billId: { kind, billId: id } },
        select: { test: true, refundState: true, status: true, business: true, payer: true },
    });
    if (proof && (proof.test || proof.refundState || proof.status !== 'CONFIRMED' ||
        proof.business !== row.businessProfileId || proof.payer !== row.customerId)) return false;
    const entry = await require('./outsidePayments/income').standingEntry(db, {
        business: row.businessProfileId, sourceType: kind + '_OUTSIDE', sourceId: id,
    });
    if (entry?.type === 'INCOME' && entry.currency === 'GHS' && entry.amountGhs != null &&
        !entry.metadata?.test && !entry.metadata?.testing && owed.eq(entry.amountGhs)) return true;
    if (!stay) return false;
    // The hotel can include the nights with other charges on the room bill.
    // A paid extras-only bill cannot prove payment for the room itself.
    const nights = await require('./stayFolioService').nightsOnBill(db, id);
    if (!nights) return false;
    const tab = await db.dineInTab.findUnique({
        where: { id: nights.tab.id },
        select: { currency: true, grandTotalGhs: true, status: true, paymentMethod: true, businessProfileId: true },
    });
    return settledTab(tab) && tab.businessProfileId === row.businessProfileId && owed.lte(tab.grandTotalGhs);
}

// Only persisted terminal states qualify. A closed tab alone can be empty,
// and a completed journey can still have a disputed or held payment.
async function purchase(db, source, id) {
    const businessProfile = { select: { category: true, isTesting: true } };
    const common = { currency: true, customerId: true, status: true, businessProfile };
    const escrow = { select: { status: true, currency: true, amountGhs: true } };
    const fields = {
        businessOrder: { amountGhs: true, completedAt: true, shopStage: true, paymentMode: true, escrow },
        dineInTab: { grandTotalGhs: true, paymentMethod: true, reservationId: true },
        transitBooking: { amountGhs: true, businessProfileId: true, escrow },
        reservation: { amountGhs: true, businessProfileId: true, depositGhs: true, escrow },
    };
    if (!Object.hasOwn(fields, source)) return null;
    const row = await db[source].findUnique({ where: { id }, select: { ...common, ...fields[source] } });
    if (!row?.customerId || row.currency !== 'GHS' || row.businessProfile?.isTesting !== false) return null;
    const category = row.businessProfile.category;
    if (source === 'dineInTab') {
        return category === 'FOOD_BEVERAGE' && !row.reservationId && settledTab(row) ? 'Eat' : null;
    }
    if (!(Number(row.amountGhs) > 0)) return null;
    const paid = row.escrow?.status === 'SETTLED' && row.escrow.currency === 'GHS' &&
        Number(row.escrow.amountGhs) >= Number(row.amountGhs);
    if (source === 'businessOrder') {
        const handedOver = row.paymentMode === 'DIRECT' && row.shopStage === 'HANDED_OVER';
        return row.status === 'COMPLETED' && row.completedAt && (paid || handedOver) ? vertical[category] : null;
    }
    const stay = source === 'reservation';
    if (stay ? category !== 'HOSPITALITY' || row.status !== 'CHECKED_OUT'
        : category !== 'LOGISTICS' || row.status !== 'COMPLETED') return null;
    if (!paid && !await paidOutside(db, source, id, row)) return null;
    return stay ? 'Stay' : 'Ride';
}

async function activity(db, source, id, app) {
    try {
        if (!id || !db?.notification?.create) return;
        const signup = source === 'signup';
        const label = signup ? null : await purchase(db, source, id);
        if (!signup && !label) return;
        const userId = await recipient(db);
        if (!userId) return;
        const member = signup && await db.user.findUnique({ where: { id }, select: { username: true, isDeleted: true } });
        if (signup && (!member?.username || member.isDeleted)) return;
        // One inbox row wins concurrent callbacks. Keep source IDs out of the payload.
        const key = createHash('sha256').update(JSON.stringify(['owner', source, id])).digest('hex').slice(0, 32);
        const record = await db.notification.create({ data: {
            id: key.replace(/(.{8})(.{4})(.{4})(.{4})(.{12})/, '$1-$2-$3-$4-$5'),
            userId, category: 'ADMIN_SYSTEM',
            title: signup ? 'New Azaman account' : label + ' purchase completed',
            body: signup ? '@' + member.username + ' joined Azaman.' : 'A customer completed a purchase in ' + label + '.',
            actionPayload: { type: signup ? 'OWNER_SIGNUP' : 'OWNER_PURCHASE' },
        } });
        await (app || theApp())?.get?.('notificationService')?.announce?.({
            ...record, pushBody: signup ? 'Open Azaman to see who joined.' : record.body,
        });
    } catch (error) {
        // A notification failure must never roll back a purchase or block sign-in.
        if (error?.code !== 'P2002') require('../src/config/logger').warn({ source }, '[owner activity] notification unavailable');
    }
}
module.exports = { activity, purchase, recipient };
