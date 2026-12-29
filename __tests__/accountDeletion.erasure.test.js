/**
 * The erasure itself: what it removes, what it must never touch, and that a
 * failure leaves nothing half done. The store is the schema-driven in-memory
 * Prisma, so a statement naming a column the schema lacks fails here.
 */
jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { NOW, store, dueRequest, financialRows } = require('../test-support/accountDeletionFixtures');
const { eraseAccount, previewErasure } = require('../services/accountDeletion/erasureService');
const { STATEMENTS, JSON_NULL } = require('../services/accountDeletion/erasurePlan');

const snapshot = (prisma, tables) => JSON.stringify(tables.map((t) => prisma.tables[t]));

function seeded(extra = {}) {
    return store({
        accountDeletionRequest: [dueRequest()],
        refreshToken: [{ id: 'r1', userId: 10 }, { id: 'r2', userId: 11 }],
        notification: [{ id: 'n1', userId: 10 }, { id: 'n2', userId: 11 }],
        contact: [{ id: 'c1', userId: 10, savedUserId: 11 }, { id: 'c2', userId: 11, savedUserId: 10 }, { id: 'c3', userId: 11, savedUserId: 11 }],
        rideSearchHistory: [{ ownerId: 10, routes: [{ from: 'Ho' }] }, { ownerId: 11, routes: [{ to: 'Accra' }] }],
        savedMomoAccount: [{ id: 'm1', userId: 10, phoneNumber: '+233200000000' }],
        directMessage: [
            { id: 'd1', senderId: 10, receiverId: 11, content: 'hello Kofi', mediaUrl: 'x.png', deletedAt: null },
            { id: 'd2', senderId: 11, receiverId: 10, content: 'hi Ama', mediaUrl: null, deletedAt: null },
        ],
        message: [
            { id: 'm1', senderId: 10, tradeId: null, content: 'private', deletedAt: null },
            { id: 'm2', senderId: 10, tradeId: 5, content: 'trade evidence', deletedAt: null },
        ],
        ad: [{ id: 1, vendorId: 10, status: 'ACTIVE', terms: 'call me on 0200000000', isBoosted: true, archivedAt: null }],
        businessProfile: [{ id: 'b1', userId: 10, isPausedByOwner: false }],
        ...financialRows(),
        ...extra,
    });
}

describe('eraseAccount', () => {
    test('erasing a customer removes their private baskets but preserves other buyers’ prices', async () => {
        const other = { id: 'kept', customerId: 11, offeredById: 10, offeredTotalGhs: '90.00' };
        const prisma = seeded({ cartOffer: [
            { id: 'requested', customerId: 10, offeredById: null },
            { id: 'used', customerId: 10, offeredById: 11, orderId: 'invoice' },
            other,
        ] });
        const out = await eraseAccount({ prisma, request: prisma.tables.accountDeletionRequest[0], now: NOW });
        expect(out.outcome).toBe('ERASED');
        expect(prisma.tables.cartOffer).toEqual([other]);
    });

    test('rewrites the user row in place: no name, contact, credential or document is left, and the id and money stay', async () => {
        const prisma = seeded();
        const out = await eraseAccount({ prisma, request: prisma.tables.accountDeletionRequest[0], now: NOW });
        expect(out.outcome).toBe('ERASED');
        const u = prisma.tables.user.find((x) => x.id === 10);
        expect(prisma.tables.user).toHaveLength(2);
        expect(u).toMatchObject({
            id: 10, isDeleted: true, tokenVersion: 4, username: 'deleted_ER-aaaaaaaaaaaaaaaaaaaaaaaa', email: 'ER-aaaaaaaaaaaaaaaaaaaaaaaa@azaman.deleted',
            googleId: null, appleId: null, influencerCode: null, twoFactorSecret: null, isTwoFactorEnabled: false, pinHash: null,
            profilePictureUrl: null, displayName: null, bio: null, phoneNumber: null, phoneVerified: false, phoneHash: null, country: null,
            legalName: null, idType: null, idNumber: null, idImageFront: null, idImageBack: null, fcmToken: null, azamanId: null,
            howHeard: null, referredByUserId: null, proofOfResidencyUrl: null, discoverable: false, isOnline: false,
        });
        expect(u.password.startsWith('!erased:')).toBe(true);
        expect(u.password).not.toMatch(/\$2a\$/);
        for (const col of ['paymentDetails', 'customShortcuts', 'settingsPreferences', 'notificationPrefs', 'onboardingInterests']) {
            expect(u[col]).toBe(JSON_NULL); // the database NULL, never the old value
        }
        // kept on purpose: the money reference points and the status
        // the routes money used to find this account by are closed, and loyalty value is forfeited
        expect(u).toMatchObject({ moolrePaymentId: null, tatumPolygonAddress: null, azmBalance: 0, activeDiscountCredit: 0, ownedCardSkins: [], equippedCardSkin: 'classic' });
        // kept on purpose: the status and the money
        expect(u).toMatchObject({ kycStatus: 'VERIFIED', referredByCode: 'KOFI1', availableBalance: 0 });
        // the other person is untouched
        expect(prisma.tables.user.find((x) => x.id === 11)).toMatchObject({ username: 'kofi', email: 'kofi@example.com', isDeleted: false });
    });

    test('deletes the personal rows, only this person\'s, and blanks shared rows without removing them', async () => {
        const prisma = seeded();
        await eraseAccount({ prisma, request: prisma.tables.accountDeletionRequest[0], now: NOW });
        expect(prisma.tables.refreshToken.map((r) => r.id)).toEqual(['r2']);
        expect(prisma.tables.notification.map((r) => r.id)).toEqual(['n2']);
        expect(prisma.tables.contact.map((r) => r.id)).toEqual(['c3']); // theirs and the ones that saved them, not an unrelated one
        expect(prisma.tables.savedMomoAccount).toHaveLength(0);
        expect(prisma.tables.rideSearchHistory).toEqual([{ ownerId: 11, routes: [{ to: 'Accra' }] }]);
        const dms = Object.fromEntries(prisma.tables.directMessage.map((m) => [m.id, m]));
        expect(dms.d1.content).toBe('');
        expect(dms.d1.mediaUrl).toBeNull();
        expect(dms.d1.deletedAt).toEqual(NOW);
        expect(dms.d2.content).toBe('hi Ama'); // the other person's words stay
        const msgs = Object.fromEntries(prisma.tables.message.map((m) => [m.id, m]));
        expect(msgs.m1.content).toBe('');
        expect(msgs.m2.content).toBe(''); // trade chat is free text too: blanked; the trade record keeps what disputes need
        expect(prisma.tables.ad[0]).toMatchObject({ status: 'ARCHIVED', terms: null, isBoosted: false, archivedAt: NOW });
        expect(prisma.tables.businessProfile[0].isPausedByOwner).toBe(true);
    });

    test('never touches a money record: every financial table is byte-for-byte what it was', async () => {
        const prisma = seeded();
        const tables = Object.keys(financialRows());
        const before = snapshot(prisma, tables);
        await eraseAccount({ prisma, request: prisma.tables.accountDeletionRequest[0], now: NOW });
        expect(snapshot(prisma, tables)).toBe(before);
        expect(prisma.tables.withdrawal[0].destination).toBe('+233200000000'); // retained as the law requires, keyed to an id that now names nobody
    });

    test('closes the request with the counts, and writes the audit row with an opaque reference and no personal data', async () => {
        const prisma = seeded();
        const out = await eraseAccount({ prisma, request: prisma.tables.accountDeletionRequest[0], now: NOW });
        const r = prisma.tables.accountDeletionRequest[0];
        expect(r).toMatchObject({ status: 'COMPLETED', activeKey: null, completedAt: NOW, processingStartedAt: null });
        expect(r.summary.statements['refreshToken']).toBe(1);
        expect(out.contact).toEqual({ email: 'ama10@example.com', fcmToken: 'fcm' });
        const audits = prisma.tables.auditLog;
        expect(audits).toHaveLength(1);
        expect(audits[0]).toMatchObject({ action: 'ACCOUNT_DELETION_ERASED', targetType: 'USER', targetId: '10' });
        expect(JSON.stringify(audits[0])).not.toMatch(/ama10|Ama|0200000000|example\.com/);
        // the points that were lost are on the record, as amounts
        expect(audits[0].metadata.forfeited).toEqual({ azmPoints: '12' });
    });

    test('a blocker that arrived during the grace period stops it and changes nothing', async () => {
        const prisma = seeded({ user: [{ ...require('../test-support/accountDeletionFixtures').person(10), availableBalance: '3.50000000' }] });
        const before = JSON.stringify(prisma.tables);
        const out = await eraseAccount({ prisma, request: prisma.tables.accountDeletionRequest[0], now: NOW });
        expect(out.outcome).toBe('BLOCKED');
        expect(out.blockers.map((b) => b.code)).toContain('WALLET_BALANCE');
        expect(JSON.stringify(prisma.tables)).toBe(before);
    });

    test('a failure in the middle rolls everything back: nothing is half erased', async () => {
        const prisma = seeded();
        const before = JSON.stringify(prisma.tables);
        // a late statement fails, after earlier ones have already deleted rows
        let calls = 0;
        prisma.businessBookmark.deleteMany = async () => { calls += 1; throw Object.assign(new Error('boom quoting ama10@example.com'), { code: 'P2003' }); };
        await expect(eraseAccount({ prisma, request: prisma.tables.accountDeletionRequest[0], now: NOW })).rejects.toThrow(/boom/);
        expect(calls).toBe(1);
        expect(JSON.stringify(prisma.tables)).toBe(before);
        expect(prisma.tables.user.find((x) => x.id === 10).isDeleted).toBe(false);
    });

    test('a failing audit write rolls the erasure back', async () => {
        const prisma = seeded();
        const before = JSON.stringify(prisma.tables);
        prisma.auditLog.create = async () => { throw new Error('audit down'); };
        await expect(eraseAccount({ prisma, request: prisma.tables.accountDeletionRequest[0], now: NOW })).rejects.toThrow('audit down');
        expect(JSON.stringify(prisma.tables)).toBe(before);
    });

    test('an account that is already erased is closed, not erased again', async () => {
        const prisma = seeded({ user: [{ ...require('../test-support/accountDeletionFixtures').person(10), isDeleted: true, email: 'ER-aaaaaaaaaaaaaaaaaaaaaaaa@azaman.deleted' }] });
        const out = await eraseAccount({ prisma, request: prisma.tables.accountDeletionRequest[0], now: NOW });
        expect(out.outcome).toBe('ALREADY_ERASED');
        expect(prisma.tables.accountDeletionRequest[0]).toMatchObject({ status: 'COMPLETED', activeKey: null });
        expect(prisma.tables.refreshToken).toHaveLength(2); // nothing was deleted
    });

    test('an account only flagged deleted by the older one-step route is still erased in full', async () => {
        const prisma = seeded({ user: [{ ...require('../test-support/accountDeletionFixtures').person(10), isDeleted: true, username: 'deleted_10', email: 'deleted_10@azaman.deleted' }] });
        const out = await eraseAccount({ prisma, request: prisma.tables.accountDeletionRequest[0], now: NOW });
        expect(out.outcome).toBe('ERASED');
        expect(prisma.tables.refreshToken.map((r) => r.id)).toEqual(['r2']);
        expect(prisma.tables.user.find((x) => x.id === 10)).toMatchObject({ email: 'ER-aaaaaaaaaaaaaaaaaaaaaaaa@azaman.deleted', phoneNumber: null, displayName: null });
    });

    test('every statement is scoped to the user: erasing user 10 leaves user 11\'s rows alone', async () => {
        const prisma = seeded({
            customerAddress: [{ id: 'a1', userId: 10 }, { id: 'a2', userId: 11 }],
            savedWallet: [{ id: 1, userId: 10 }, { id: 2, userId: 11 }],
            review: [{ id: 1, reviewerId: 10, comment: 'x' }, { id: 2, reviewerId: 11, comment: 'y' }],
        });
        await eraseAccount({ prisma, request: prisma.tables.accountDeletionRequest[0], now: NOW });
        expect(prisma.tables.customerAddress.map((r) => r.id)).toEqual(['a2']);
        expect(prisma.tables.savedWallet.map((r) => r.id)).toEqual([2]);
        expect(prisma.tables.review.map((r) => r.comment)).toEqual([null, 'y']);
    });
});

describe('money rows that are kept: only personal text is blanked', () => {
    const rows = () => ({
        trade: [
            { id: 1, userId: 10, vendorId: 11, status: 'COMPLETED', proofUrl: 'proof.png', senderFiatName: 'Ama K', buyerPaymentDetails: { momo: '0200000000' }, vendorPaymentDetails: { bank: 'vendor-bank' } },
            { id: 2, userId: 11, vendorId: 10, status: 'COMPLETED', proofUrl: 'other.png', senderFiatName: 'Kofi', buyerPaymentDetails: { momo: '0244' }, vendorPaymentDetails: { bank: 'my-bank' } },
        ],
        businessOrder: [{ id: 'o1', customerId: 10, status: 'COMPLETED', deliveryAddress: { street: '1 Test St' }, customerNotes: 'gate code 1234', deliveryNotes: 'leave at door' }],
        orderTracking: [{ id: 'ot1', orderId: 'o1', deliveryAddress: '1 Test St' }, { id: 'ot2', orderId: 'o9', deliveryAddress: 'someone else' }],
        transitBooking: [{ id: 'tb1', customerId: 10, status: 'COMPLETED', pickupAddress: 'Home', dropoffAddress: 'Work', customerNote: 'call me' }],
        reservation: [{ id: 'rv1', customerId: 10, status: 'CHECKED_OUT', customerNotes: 'allergic' }],
        peerTransfer: [{ id: 'pt1', senderId: 10, receiverId: 11, status: 'COMPLETED', reference: 'rent for Kofi' }, { id: 'pt2', senderId: 11, receiverId: 10, status: 'COMPLETED', reference: 'lunch' }, { id: 'pt3', senderId: 11, receiverId: 11, status: 'COMPLETED', reference: 'mine' }],
        auditLog: [
            { id: 'al1', actorId: 10, actorName: 'ama10', ipAddress: '10.0.0.1', action: 'LOGIN', targetType: 'USER', targetId: '10', metadata: {} },
            { id: 'al2', actorId: 11, actorName: 'kofi', ipAddress: '10.0.0.2', action: 'LOGIN', targetType: 'USER', targetId: '11', metadata: {} },
        ],
    });
    const run = async () => {
        const prisma = seeded(rows());
        await eraseAccount({ prisma, request: prisma.tables.accountDeletionRequest[0], now: NOW });
        return prisma;
    };

    test('trade payment details and proofs go on the side of the person; the trade and the other side stay', async () => {
        const t = Object.fromEntries((await run()).tables.trade.map((x) => [x.id, x]));
        expect(t[1]).toMatchObject({ proofUrl: null, senderFiatName: null, buyerPaymentDetails: JSON_NULL, status: 'COMPLETED', userId: 10, vendorId: 11 });
        expect(t[1].vendorPaymentDetails).toEqual({ bank: 'vendor-bank' }); // the other person's bank details are not this person's to erase
        expect(t[2].vendorPaymentDetails).toBe(JSON_NULL); // this person was the vendor on trade 2
        expect(t[2]).toMatchObject({ proofUrl: 'other.png', senderFiatName: 'Kofi', buyerPaymentDetails: { momo: '0244' } });
    });

    test('order, tracking, ride, stay and transfer text goes; ids, status and links stay', async () => {
        const p = await run();
        expect(p.tables.businessOrder[0]).toMatchObject({ id: 'o1', status: 'COMPLETED', customerId: 10, deliveryAddress: JSON_NULL, customerNotes: null, deliveryNotes: null });
        const ot = Object.fromEntries(p.tables.orderTracking.map((x) => [x.id, x]));
        expect(ot.ot1.deliveryAddress).toBeNull();
        expect(ot.ot2.deliveryAddress).toBe('someone else'); // reached only through this person's own orders
        expect(p.tables.transitBooking[0]).toMatchObject({ status: 'COMPLETED', pickupAddress: '', dropoffAddress: '', customerNote: null });
        expect(p.tables.reservation[0]).toMatchObject({ status: 'CHECKED_OUT', customerNotes: null });
        const pt = Object.fromEntries(p.tables.peerTransfer.map((x) => [x.id, x.reference]));
        expect(pt).toEqual({ pt1: null, pt2: null, pt3: 'mine' });
    });

    test('the audit trail stays but no longer names the person: only the opaque reference', async () => {
        const p = await run();
        const al = Object.fromEntries(p.tables.auditLog.map((x) => [x.id, x]));
        expect(al.al1).toMatchObject({ actorId: 10, actorName: 'ER-aaaaaaaaaaaaaaaaaaaaaaaa', ipAddress: null, action: 'LOGIN' });
        expect(al.al2).toMatchObject({ actorName: 'kofi', ipAddress: '10.0.0.2' });
        expect(p.tables.auditLog.filter((x) => x.action === 'ACCOUNT_DELETION_ERASED')).toHaveLength(1);
    });
});

describe('forfeited points and a switch turned off mid-way', () => {
    const { person } = require('../test-support/accountDeletionFixtures');

    test('points and discount credit the person never agreed to lose stop the erasure', async () => {
        const prisma = seeded({ accountDeletionRequest: [dueRequest({ forfeitAcknowledgedAt: null })], user: [person(10, { activeDiscountCredit: '4.5' }), person(11)] });
        const before = JSON.stringify(prisma.tables.user);
        const out = await eraseAccount({ prisma, request: prisma.tables.accountDeletionRequest[0], now: NOW });
        expect(out.outcome).toBe('BLOCKED');
        expect(out.blockers).toEqual([expect.objectContaining({ code: 'FORFEIT_NOT_ACKNOWLEDGED', detail: { azmPoints: '12', discountCredit: '4.5' } })]);
        expect(JSON.stringify(prisma.tables.user)).toBe(before);
    });

    test('points earned after the agreement need a fresh one: the erasure waits and changes nothing', async () => {
        // They agreed to lose 12 points; they now hold 12 points and 4.5 of discount credit earned since.
        const prisma = seeded({ user: [person(10, { activeDiscountCredit: '4.5' }), person(11)] });
        const before = JSON.stringify(prisma.tables.user);
        const out = await eraseAccount({ prisma, request: prisma.tables.accountDeletionRequest[0], now: NOW });
        expect(out.outcome).toBe('BLOCKED');
        expect(out.blockers).toEqual([expect.objectContaining({ code: 'FORFEIT_INCREASED', detail: { azmPoints: '12', discountCredit: '4.5' } })]);
        expect(JSON.stringify(prisma.tables.user)).toBe(before);
    });

    test('more points than agreed to also wait; fewer or equal do not', async () => {
        const more = seeded({ user: [person(10, { azmBalance: 20 }), person(11)] });
        expect((await eraseAccount({ prisma: more, request: more.tables.accountDeletionRequest[0], now: NOW })).outcome).toBe('BLOCKED');
        const fewer = seeded({ user: [person(10, { azmBalance: 5 }), person(11)] });
        expect((await eraseAccount({ prisma: fewer, request: fewer.tables.accountDeletionRequest[0], now: NOW })).outcome).toBe('ERASED');
    });

    test('with the agreement, both are zeroed and the amounts are in the audit row', async () => {
        const prisma = seeded({ accountDeletionRequest: [dueRequest({ forfeitSnapshot: { azmPoints: '12', discountCredit: '4.5' } })], user: [person(10, { activeDiscountCredit: '4.5' }), person(11)] });
        const out = await eraseAccount({ prisma, request: prisma.tables.accountDeletionRequest[0], now: NOW });
        expect(out.outcome).toBe('ERASED');
        expect(prisma.tables.user.find((x) => x.id === 10)).toMatchObject({ azmBalance: 0, activeDiscountCredit: 0 });
        expect(prisma.tables.auditLog.find((a) => a.action === 'ACCOUNT_DELETION_ERASED').metadata.forfeited).toEqual({ azmPoints: '12', discountCredit: '4.5' });
    });

    test.each([
        ['the switch was turned off', { enabled: false, dryRun: false }],
        ['the dry run was put back on', { enabled: true, dryRun: true }],
        ['the setting row is gone', null],
    ])('%s while it waited: nothing is erased', async (_n, setting) => {
        const prisma = seeded({ accountDeletionSetting: setting ? [{ id: 1, graceDays: 30, armedById: null, armedAt: null, updatedById: 1, updatedAt: NOW, ...setting }] : [] });
        const before = JSON.stringify(prisma.tables);
        const out = await eraseAccount({ prisma, request: prisma.tables.accountDeletionRequest[0], now: NOW });
        expect(out.outcome).toBe('HELD');
        expect(JSON.stringify(prisma.tables)).toBe(before);
    });
});

describe('previewErasure (the dry run)', () => {
    test('counts what would be touched and writes nothing at all', async () => {
        const prisma = seeded();
        const before = JSON.stringify(prisma.tables);
        const steps = await previewErasure(prisma, 10);
        expect(JSON.stringify(prisma.tables)).toBe(before);
        const byId = Object.fromEntries(steps.map((s) => [s.id, s.count]));
        expect(byId.refreshToken).toBe(1);
        expect(byId['contact.owner']).toBe(1);
        expect(byId['contact.saved']).toBe(1);
        expect(byId.directMessage).toBe(1);
        expect(byId.message).toBe(2); // trade chat too
        expect(steps).toHaveLength(STATEMENTS.length);
    });
});

test('erasure clears private payment material even after the friendship is gone', async () => {
    const prisma = seeded({
        friendship: [],
        externalPayment: [
            { id: 'first', requesterId: 10, addresseeId: 11, payload: 'a' },
            { id: 'second', requesterId: 12, addresseeId: 10, payload: 'b' },
            { id: 'other', requesterId: 12, addresseeId: 11, payload: 'c' },
        ],
        externalPaymentEvent: ['first', 'second', 'other'].map(recordId =>
            ({ recordId, version: 2, receipt: 'image', figures: 'amount' })),
    });
    await eraseAccount({ prisma, request: prisma.tables.accountDeletionRequest[0], now: NOW });
    expect(prisma.tables.externalPayment.map(p => p.payload)).toEqual([null, null, 'c']);
    expect(prisma.tables.externalPaymentEvent.map(p => p.receipt)).toEqual([null, null, 'image']);
    expect(prisma.tables.externalPaymentEvent.map(p => p.figures)).toEqual(['amount', 'amount', 'amount']);
});
