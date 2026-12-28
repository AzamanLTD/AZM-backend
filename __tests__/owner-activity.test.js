'use strict';

const { activity, purchase } = require('../services/ownerActivity');
const { PrismaClient } = require('@prisma/client');
const { seedUser } = require('./helpers/factories');

const settled = { currency: 'GHS', amountGhs: 10, status: 'SETTLED' };
const cases = [
    ['businessOrder', 'RETAIL', 'Shop', { status: 'COMPLETED', completedAt: new Date(), shopStage: 'HANDED_OVER', paymentMode: 'DIRECT' }],
    ['businessOrder', 'FUEL', 'Fuel', { status: 'COMPLETED', completedAt: new Date(), escrow: settled }],
    ['businessOrder', 'FOOD_BEVERAGE', 'Eat', { status: 'COMPLETED', completedAt: new Date(), escrow: settled }],
    ['dineInTab', 'FOOD_BEVERAGE', 'Eat', { status: 'PAID', paymentMethod: 'CASH', grandTotalGhs: 10 }],
    ['dineInTab', 'FOOD_BEVERAGE', 'Eat', { status: 'CLOSED', paymentMethod: 'AZAMAN_BALANCE', grandTotalGhs: 10 }],
    ['transitBooking', 'LOGISTICS', 'Ride', { status: 'COMPLETED', escrow: settled }],
    ['reservation', 'HOSPITALITY', 'Stay', { status: 'CHECKED_OUT', escrow: settled }],
];

test.each(cases)('%s %s requires a paid completed customer journey', async (source, category, label, data) => {
    const businessProfile = { category, isTesting: false };
    const check = patch => purchase({ [source]: { findUnique: async () => ({
        ...data, businessProfile, currency: 'GHS', customerId: 8, amountGhs: 10, ...patch,
    }) } }, source, 'one');
    expect(await check({})).toBe(label);
    for (const patch of [{ status: 'PAID_PART' }, { customerId: null }, { currency: null },
        { businessProfile: { ...businessProfile, isTesting: true } }, { amountGhs: null, grandTotalGhs: null }]) {
        expect(await check(patch)).toBeFalsy();
    }
    if (data.escrow) {
        for (const escrow of [null, { ...settled, status: 'HELD' }, { ...settled, amountGhs: 5 }]) {
            expect(await check({ escrow })).toBeFalsy();
        }
    }
    if (source === 'dineInTab') expect(await check({ reservationId: 'stay' })).toBeFalsy();
});

test.each([['PAID', 'MOMO'], ['PAID', 'BANK'], ['CLOSED', 'SPLIT'], ['CLOSED', 'CASH']])(
    'Eat counts a fully settled %s %s tab but never a transfer to a room', async (status, paymentMethod) => {
        const tab = { currency: 'GHS', customerId: 9, grandTotalGhs: 10, status, paymentMethod,
            businessProfile: { category: 'FOOD_BEVERAGE', isTesting: false } };
        const check = patch => purchase({ dineInTab: { findUnique: async () => ({ ...tab, ...patch }) } }, 'dineInTab', 't');
        expect(await check({})).toBe('Eat');
        expect(await check({ status: 'FINALIZED' })).toBeNull();
        expect(await check({ paymentMethod: 'ROOM' })).toBeNull();
        expect(await check({ reservationId: 'hotel' })).toBeNull();
    });

test.each([['reservation', 'HOSPITALITY', 'CHECKED_OUT', 'Stay'], ['transitBooking', 'LOGISTICS', 'COMPLETED', 'Ride']])(
    '%s requires the whole fare or room payment after the journey', async (source, category, status, label) => {
        const row = { businessProfileId: 'shop', customerId: 8, currency: 'GHS', amountGhs: 15, status,
            businessProfile: { category, isTesting: false } };
        const entry = { type: 'INCOME', currency: 'GHS', amountGhs: 15, id: 'entry' };
        const proof = { business: 'shop', payer: 8, status: 'CONFIRMED' };
        const db = {
            [source]: { findUnique: async () => row },
            outsidePayment: { findUnique: async () => proof },
            businessLedgerEntry: { findFirst: jest.fn(async () => entry), findUnique: jest.fn(async () => null) },
        };
        const check = () => purchase(db, source, 'booking');
        expect(await check()).toBe(label);
        expect(db.businessLedgerEntry.findFirst).toHaveBeenCalledWith(expect.objectContaining({
            where: { businessProfileId: 'shop', sourceType: label === 'Ride' ? 'SEAT_OUTSIDE' : 'STAY_OUTSIDE',
                sourceId: 'booking', reversalOfId: null },
        }));
        row.status = 'CONFIRMED';
        expect(await check()).toBeNull();
        row.status = status;
        proof.refundState = 'SENT';
        expect(await check()).toBeNull();
        proof.refundState = null;
        proof.status = 'WAITING';
        expect(await check()).toBeNull();
        proof.status = 'CONFIRMED';
        db.businessLedgerEntry.findUnique.mockResolvedValueOnce({ id: 'reversed' });
        expect(await check()).toBeNull();
        entry.amountGhs = 10;
        expect(await check()).toBeNull();
        if (label !== 'Stay') return;
        row.depositGhs = 5;
        expect(await check()).toBe('Stay');
        db.businessLedgerEntry.findFirst.mockResolvedValue(null);
        const tab = { id: 'tab', status: 'PAID', paymentMethod: 'CASH', businessProfileId: 'shop',
            currency: 'GHS', grandTotalGhs: 20 };
        db.dineInTab = { findUnique: async () => tab };
        db.dineInTabItem = { findMany: async () => [{ name: 'Breakfast' }] };
        expect(await check()).toBeNull();
        db.dineInTabItem.findMany = async () => [{ name: 'Room 1 · 2 nights' }];
        expect(await check()).toBe('Stay');
        tab.paymentMethod = null;
        expect(await check()).toBeNull();
    });

(process.env.TEST_DATABASE_URL ? describe : describe.skip)('owner delivery', () => {
    const db = new PrismaClient();
    const announce = jest.fn();
    const app = { get: () => ({ announce }) };
    const previous = process.env.OWNER_ACTIVITY_USER_ID;
    let member, owner, second;
    beforeAll(async () => {
        delete process.env.OWNER_ACTIVITY_USER_ID;
        member = await seedUser(db);
        owner = await seedUser(db, { role: 'ADMIN' });
        second = await seedUser(db, { role: 'ADMIN' });
        await db.adminRoleAssignment.create({ data: { userId: owner.id, role: 'SUPER_ADMIN' } });
    });
    afterAll(async () => {
        if (previous === undefined) delete process.env.OWNER_ACTIVITY_USER_ID;
        else process.env.OWNER_ACTIVITY_USER_ID = previous;
        await db.adminRoleAssignment.deleteMany({ where: { userId: { in: [owner.id, second.id] } } });
        await db.$disconnect();
    });
    test('purchase lookups match the database schema', async () => {
        for (const source of ['businessOrder', 'reservation', 'dineInTab', 'transitBooking']) {
            expect(await purchase(db, source, '00000000-0000-0000-0000-000000000000')).toBeNull();
        }
    });
    test('concurrent callbacks write once and push no email or handle', async () => {
        process.env.OWNER_ACTIVITY_USER_ID = String(owner.id);
        await Promise.all([1, 2].map(() => activity(db, 'signup', member.id, app)));
        const rows = await db.notification.findMany({ where: { userId: owner.id } });
        expect(rows).toHaveLength(1);
        expect(rows[0].body).toContain(member.username);
        expect(announce).toHaveBeenCalledTimes(1);
        const { pushBody, title, actionPayload } = announce.mock.calls[0][0];
        for (const secret of [member.email, member.username]) expect(JSON.stringify({ pushBody, title, actionPayload })).not.toContain(secret);
    });
    test('handover sends one private purchase notice only after completion', async () => {
        process.env.OWNER_ACTIVITY_USER_ID = String(owner.id);
        const order = { customerId: member.id, currency: 'GHS', paymentMode: 'DIRECT', amountGhs: 42,
            businessProfile: { category: 'RETAIL', isTesting: false }, status: 'AWAITING_PAYMENT' };
        const source = { notification: db.notification, $queryRaw: db.$queryRaw.bind(db),
            businessOrder: { findUnique: async () => order } };
        const id = require('node:crypto').randomUUID();
        const send = () => activity(source, 'businessOrder', id, app);
        announce.mockClear();
        await send();
        expect(announce).not.toHaveBeenCalled();
        Object.assign(order, { status: 'COMPLETED', completedAt: new Date(), shopStage: 'HANDED_OVER' });
        await Promise.all([send(), send()]);
        expect(announce).toHaveBeenCalledTimes(1);
        expect(announce).toHaveBeenCalledWith(expect.objectContaining({
            userId: owner.id, title: 'Shop purchase completed', actionPayload: { type: 'OWNER_PURCHASE' },
        }));
    });
    test('ambiguous roles, ordinary members and demoted owners receive nothing', async () => {
        await db.adminRoleAssignment.create({ data: { userId: second.id, role: 'SUPER_ADMIN' } });
        delete process.env.OWNER_ACTIVITY_USER_ID;
        announce.mockClear();
        const send = () => activity(db, 'signup', second.id, app);
        await send();
        process.env.OWNER_ACTIVITY_USER_ID = String(member.id);
        await send();
        await db.user.update({ where: { id: owner.id }, data: { role: 'USER' } });
        process.env.OWNER_ACTIVITY_USER_ID = String(owner.id);
        await send();
        expect(announce).not.toHaveBeenCalled();
        process.env.OWNER_ACTIVITY_USER_ID = String(second.id);
        await send();
        expect(announce).toHaveBeenLastCalledWith(expect.objectContaining({ userId: second.id }));
    });
});
