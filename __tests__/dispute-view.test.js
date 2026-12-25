// __tests__/dispute-view.test.js
// What each side of a dispute may read, against a real PostgreSQL: a wrong
// column or relation name in the query fails here, where a stub would not.

const { seedEscrowTicket, seedUser } = require('./helpers/factories');

const hasDb = !!process.env.TEST_DATABASE_URL;
const describeOrSkip = hasDb ? describe : describe.skip;

describeOrSkip('reading one dispute', () => {
    let prisma;
    let readDispute;

    beforeAll(() => {
        process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
        const { PrismaClient } = require('@prisma/client');
        prisma = new PrismaClient();
        ({ readDispute } = require('../services/disputeView'));
    });
    afterAll(async () => { if (prisma) await prisma.$disconnect(); });
    afterEach(async () => {
        await prisma.$executeRawUnsafe('TRUNCATE TABLE "User" RESTART IDENTITY CASCADE');
    }, 15000);

    async function disputed(data = {}) {
        const seeded = await seedEscrowTicket(prisma, 'DISPUTED');
        const dispute = await prisma.escrowDispute.create({
            data: { escrowId: seeded.escrow.id, raisedById: seeded.payer.id, reason: 'It never came.', ...data },
        });
        return { ...seeded, dispute };
    }

    test('the person who opened it reads what it is about and their own words', async () => {
        const { payer, ticket, dispute } = await disputed();
        const seen = await readDispute(prisma, { disputeId: dispute.id, userId: payer.id });
        expect(seen).toMatchObject({
            id: dispute.id, state: 'IN_REVIEW', side: 'PAYER', openedByMe: true,
            reason: 'It never came.', outcome: null, decidedAt: null,
            about: { kind: 'AGREEMENT', id: ticket.id, reference: null },
        });
        expect(seen.openedAt).toEqual(dispute.createdAt);
    });

    test('the people who rule on disputes are told what each one is about, with the reason and pictures', async () => {
        const { ticket, dispute } = await disputed({ evidenceUrls: ['https://res.cloudinary.com/azaman/a.jpg'] });
        const { getEscrowDisputes } = require('../controllers/adminController');
        const res = { status(code) { this.code = code; return this; }, json(body) { this.body = body; return this; } };
        await getEscrowDisputes({ query: {}, app: { get: (name) => (name === 'prisma' ? prisma : undefined) } }, res);
        expect(res.code).toBe(200);
        expect(res.body.disputes).toHaveLength(1);
        expect(res.body.disputes[0]).toMatchObject({
            id: dispute.id, reason: 'It never came.', evidenceUrls: ['https://res.cloudinary.com/azaman/a.jpg'],
            about: { kind: 'AGREEMENT', id: ticket.id, reference: null, businessName: null },
        });
    });

    test('money that is not cedis is unknown, not nought', async () => {
        const { payer, dispute } = await disputed();
        expect((await readDispute(prisma, { disputeId: dispute.id, userId: payer.id })).amountGhs).toBeNull();
    });

    test('the other side is not shown the reason', async () => {
        const { payee, dispute } = await disputed();
        const seen = await readDispute(prisma, { disputeId: dispute.id, userId: payee.id });
        expect(seen).toMatchObject({ side: 'PAYEE', openedByMe: false, reason: null });
    });

    test('a decision is told, and the reviewer\'s notes are not', async () => {
        const { payee, dispute } = await disputed({
            status: 'RESOLVED', ruling: 'SPLIT', payerPct: 40, payeePct: 60,
            rulingNotes: 'private note', resolvedAt: new Date('2026-12-24T10:00:00Z'),
        });
        const seen = await readDispute(prisma, { disputeId: dispute.id, userId: payee.id });
        expect(seen).toMatchObject({ state: 'DECIDED', outcome: 'SPLIT', payerPercent: 40, payeePercent: 60 });
        expect(JSON.stringify(seen)).not.toContain('private note');
    });

    test('somebody else, and an id that does not exist, get nothing', async () => {
        const { dispute } = await disputed();
        const stranger = await seedUser(prisma);
        expect(await readDispute(prisma, { disputeId: dispute.id, userId: stranger.id })).toBeNull();
        expect(await readDispute(prisma, { disputeId: 'no-such', userId: stranger.id })).toBeNull();
    });
});

describe('what a dispute is about', () => {
    const { readDispute } = require('../services/disputeView');
    const shop = { id: 'b1', businessName: 'Makola Trading' };
    const read = (escrow) => readDispute({
        escrowDispute: {
            findUnique: async () => ({
                id: 'd1', raisedById: 2, reason: 'x', status: 'ASSIGNED', createdAt: new Date(),
                escrow: { payerId: 1, payeeId: 2, ticketId: 't1', currency: 'GHS', amountGhs: '1250.5', ...escrow },
            }),
        },
    }, { disputeId: 'd1', userId: 1 });

    test.each([
        ['ORDER', { businessOrder: { id: 'o1', orderRef: 'ORD-1', businessProfile: shop } }, 'ORD-1'],
        ['RESERVATION', { reservation: { id: 'r1', reservationRef: 'RES-1', businessProfile: shop } }, 'RES-1'],
        ['TRIP', { transitBooking: { id: 'k1', bookingRef: 'TRN-1', businessProfile: shop } }, 'TRN-1'],
        ['TABLE', { dineInTab: { id: 'x1', businessProfile: shop } }, null],
    ])('%s', async (kind, escrow, reference) => {
        const seen = await read(escrow);
        expect(seen.about).toMatchObject({ kind, reference, businessName: 'Makola Trading' });
        expect(seen.amountGhs).toBe('1250.50');
        expect(seen.state).toBe('IN_REVIEW');
    });
});
