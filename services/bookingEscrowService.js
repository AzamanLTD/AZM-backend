// services/bookingEscrowService.js
// =============================================================================
// AZAMAN — BOOKING ESCROW SERVICE (2026-07-02)
// Shared escrow wiring for Reservations (hotels) and TransitBookings (transit).
// Also provides splitReleaseFundedEscrow — the no-show penalty primitive.
// =============================================================================

const logger = require('../src/config/logger');
const { randomUUID } = require('crypto');
const { runDoubleCheck } = require('../utils/securityCheck');

const BOOKING_ESCROW_FEE_PCT = 0.005;
const MAX_PENALTY_PCT = 0.50;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

const _round6 = (n) => parseFloat(Number(n).toFixed(6));
const _escrowError = (code) => Object.assign(new Error(code), { code });

const { Prisma } = require('@prisma/client');
const ledger = require('./ledgerService');
const { refuseSecondPayment } = require('./outsidePayments/record');
const _exact = (n) => (n instanceof Prisma.Decimal ? n.toFixed(8) : Number(n).toFixed(8));

// Cedi booking escrows (a coach seat at a cedi fare): the money moves through
// the cedi postings (ghsEscrowPostings), the escrow row and its lifecycle are
// the same as a USDC booking escrow. Required lazily (escrowService requires
// this module's neighbours).
const _ghs = () => require('./ghsEscrowPostings');
const GHS = 'GHS';
const isGhsEscrow = (escrow) => !!escrow && escrow.currency === GHS;

const _ensureProfitFeesSingleton = async (tx) =>
    tx.systemProfitFees.upsert({ where: { id: 1 }, update: {}, create: { id: 1, balance: 0.0 } });

// r25+r29 integration authority. The caller already owns the escrow-row claim,
// which is the shared first lock for funding and terminal lifecycle operations.
// PENDING may be confirmed by funding; CONFIRMED is valid convergence. Every
// other state is terminal/incompatible and aborts the whole financial tx.
const _claimReservationForFundingTx = async (tx, { bookingId, escrowId }) => {
    const claimed = await tx.reservation.updateMany({
        where: { id: bookingId, escrowId, status: 'PENDING' },
        data: { status: 'CONFIRMED', confirmedAt: new Date() },
    });
    if (claimed.count === 1) return;

    const current = await tx.reservation.findUnique({
        where: { id: bookingId },
        select: { status: true, escrowId: true },
    });
    if (current?.status === 'CONFIRMED' && current.escrowId === escrowId) return;
    throw _escrowError('RESERVATION_FUNDING_CONFLICT');
};

// r41.audit-followup — TRANSIT funding authority (fund-after-cancellation
// race). Transit funding previously confirmed the booking with a best-effort
// tail updateMany that never failed on a terminal booking. A cancellation
// that won the shared escrow lock first committed TransitBooking=CANCELLED
// while the escrow stayed DRAFT; the queued funding then claimed DRAFT→FUNDED,
// debited the payer, posted ledger/fees, and committed a stranded-funds FUNDED
// escrow on a CANCELLED booking. Funding now validates the ESCROW-LINKED
// booking inside the same transaction, right after the escrow claim (the
// escrow-first → booking lock order is preserved, so funding and every
// terminal lifecycle operation serialize through the escrow row):
//   • the caller-supplied bookingId must match the escrow-linked booking —
//     linkage is authoritative, never trusted from caller input;
//   • PENDING is confirmed atomically in the same transaction;
//   • CONFIRMED / IN_PROGRESS converge without rewriting (the established
//     transit contract funds bookings already past confirmation);
//   • every other state (CANCELLED, NO_SHOW, COMPLETED) or a mismatched
//     linkage fails closed — the escrow claim rolls back before ANY
//     economic mutation commits.
const TRANSIT_FUNDABLE_PRE_TERMINAL = ['PENDING', 'CONFIRMED', 'IN_PROGRESS'];
const _claimTransitBookingForFundingTx = async (tx, { bookingId, escrowId }) => {
    const linked = await tx.transitBooking.findFirst({
        where: { escrowId },
        select: { id: true, status: true },
    });
    if (!linked || linked.id !== bookingId) {
        throw _escrowError('TRANSIT_FUNDING_CONFLICT');
    }
    if (linked.status === 'PENDING') {
        const claimed = await tx.transitBooking.updateMany({
            where: { id: bookingId, escrowId, status: 'PENDING' },
            data: { status: 'CONFIRMED' },
        });
        if (claimed.count === 1) return;
        // The PENDING claim lost to a racing lifecycle decision inside the
        // escrow-serialized window — re-read and converge or fail closed.
        const current = await tx.transitBooking.findUnique({
            where: { id: bookingId },
            select: { status: true },
        });
        if (current && TRANSIT_FUNDABLE_PRE_TERMINAL.includes(current.status)) return;
        throw _escrowError('TRANSIT_FUNDING_CONFLICT');
    }
    if (linked.status === 'CONFIRMED' || linked.status === 'IN_PROGRESS') return;
    // CANCELLED / NO_SHOW / COMPLETED — terminal or incompatible: fail
    // closed, rolling back the escrow claim before any money moves.
    throw _escrowError('TRANSIT_FUNDING_CONFLICT');
};

// The booking-escrow fee: GlobalSettings.smartEscrowFeePct when set, else
// 0.5%. One function, so a quote and the escrow it describes always agree.
const bookingEscrowFee = (settings, amountUsdc) => {
    const feePct = settings && settings.smartEscrowFeePct != null
        ? Number(settings.smartEscrowFeePct) : BOOKING_ESCROW_FEE_PCT;
    return { feePct, feeUsdc: _round6(Number(amountUsdc) * feePct) };
};

// Transaction-aware core of createBookingEscrow: the ticket, the DRAFT
// escrow and the booking link, in the caller's transaction. A booking that
// is created and paid in one commit (transit wallet pay) composes this with
// _fundBookingEscrowTx, so the seats, the escrow and the money commit or
// roll back together.
//
// currency 'GHS' (a cedi stay, or a coach seat at a cedi fare): amountGhs
// and feeGhs are the money, exact pesewas; the escrow is a GHS SmartEscrow
// (amountUsdc/feeUsdc NULL, the database's currency-shape CHECK), funded,
// released, refunded and split in cedis through services/ghsEscrowPostings.
const _createBookingEscrowTx = async (tx, {
    bookingType, bookingId, payerId, payeeId,
    amount, feeUsdc, businessProfileId, deliveryTerms, expiresAt,
    currency = null, amountGhs = null, feeGhs = null,
}) => {
    const model = bookingType === 'RESERVATION' ? 'reservation' : 'transitBooking';
    const cedi = currency === GHS;
    if (cedi && (amountGhs == null || feeGhs == null)) {
        throw _escrowError('GHS_AMOUNT_REQUIRED');
    }
    const ticket = await tx.ticket.create({
        data: {
            creatorId: payerId, counterpartyId: payeeId,
            name: bookingType === 'RESERVATION' ? 'Reservation Chat' : 'Transit Booking Chat',
            type: 'ESCROW', targetAmount: cedi ? amountGhs : amount, targetCurrency: cedi ? 'GHS' : 'USDC',
            status: 'OPEN', businessProfileId, lastActivityAt: new Date(),
        }
    });

    const escrow = await tx.smartEscrow.create({
        data: {
            ticketId: ticket.id, payerId, payeeId,
            ...(cedi
                ? { currency: 'GHS', amountUsdc: null, feeUsdc: null, amountGhs: new Prisma.Decimal(String(amountGhs)), feeGhs: new Prisma.Decimal(String(feeGhs)) }
                : { amountUsdc: amount, feeUsdc }),
            status: 'DRAFT',
            deliveryTerms: deliveryTerms || `Booking deposit for ${bookingType}`,
            expiresAt,
        }
    });

    // r29: a terminal reservation can never acquire a fresh,
    // fundable escrow after its lifecycle decision has committed.
    // r41.audit-followup: the same terminal-linking authority now covers
    // TRANSIT — CANCELLED / NO_SHOW / COMPLETED bookings can never
    // acquire a new fundable escrow (a create/link racing a cancellation
    // previously could attach a DRAFT escrow to a terminal booking).
    // PENDING/CONFIRMED/IN_PROGRESS stays the legal pre-terminal set,
    // preserving the established IN_PROGRESS test/setup contract.
    const linkWhere = bookingType === 'RESERVATION'
        ? { id: bookingId, escrowId: null, status: { in: ['PENDING', 'CONFIRMED'] } }
        : { id: bookingId, escrowId: null, status: { in: TRANSIT_FUNDABLE_PRE_TERMINAL } };
    const linked = await tx[model].updateMany({
        where: linkWhere,
        data: { escrowId: escrow.id, ticketId: ticket.id }
    });
    if (linked.count !== 1) {
        const err = new Error(`${bookingType} booking is missing or already linked to an escrow.`);
        err.code = 'BOOKING_ESCROW_LINK_CONFLICT';
        throw err;
    }
    // The booking's row is held by the update above. Money the business already
    // has for it, or a proof it has to check, stops this payment.
    const booking = typeof tx[model].findFirst === 'function' ? await tx[model].findFirst({ where: { id: bookingId }, select: { metadata: true } }) : null;
    await refuseSecondPayment(tx, bookingType === 'RESERVATION' ? 'STAY' : 'SEAT', bookingId, {
        direct: Boolean(booking?.metadata?.directPayment || booking?.metadata?.paidBy === 'CASH'),
    });

    return { ticket, escrow };
};

// 1. CREATE BOOKING ESCROW — DRAFT state, no money moves.
const createBookingEscrow = async (prisma, {
    bookingType, bookingId, payerId, payeeId,
    amountUsdc, businessProfileId, deliveryTerms
}) => {
    if (!bookingType || !['RESERVATION', 'TRANSIT'].includes(bookingType))
        throw new Error('bookingType must be RESERVATION or TRANSIT.');
    if (!bookingId) throw new Error('bookingId is required.');
    if (!payerId || !payeeId) throw new Error('payerId and payeeId are required.');
    const amount = Number(amountUsdc);
    if (!Number.isFinite(amount) || amount <= 0)
        throw new Error('amountUsdc must be a positive number.');
    if (payerId === payeeId) throw new Error('Payer and payee cannot be the same user.');

    const settings = await prisma.globalSettings.findUnique({ where: { id: 1 } });
    const { feeUsdc } = bookingEscrowFee(settings, amount);
    const reference = randomUUID();
    const expiresAt = new Date(Date.now() + 24 * HOUR_MS);

    // Ticket, escrow, and booking linkage form one logical aggregate. A failure
    // in any write must leave no orphan ticket/escrow or half-linked booking.
    const result = await prisma.$transaction((tx) => _createBookingEscrowTx(tx, {
        bookingType, bookingId, payerId, payeeId,
        amount, feeUsdc, businessProfileId, deliveryTerms, expiresAt,
    }));

    return { escrow: result.escrow, ticket: result.ticket, reference };
};

// Transaction-aware core of fundBookingEscrow: the escrow claim, the
// booking confirmation, the payer debit, the fee, the ledger posting and
// the history rows, in the caller's transaction. The caller runs the
// pre-flight ledger audit (runDoubleCheck) before opening it.
const _fundBookingEscrowTx = async (tx, {
    escrowId, payerId, bookingType, bookingId, fundedExpiryDays, reference,
    fundedExpiresAt = null,
}) => {
    const escrow = await tx.smartEscrow.findUnique({ where: { id: escrowId }, include: { ticket: true } });
    if (!escrow) throw new Error('Escrow not found.');
    if (escrow.payerId !== payerId) throw new Error('Only the payer can fund this escrow.');
    if (escrow.status !== 'DRAFT') throw new Error(`Escrow cannot be funded from status ${escrow.status}.`);
    if (isGhsEscrow(escrow) && bookingType === 'TRANSIT') {
        return _fundGhsBookingEscrowTx(tx, escrow, {
            escrowId, payerId, bookingType, bookingId, fundedExpiryDays, reference, fundedExpiresAt,
        });
    }

    // r25+r29 P0 — SHARED AUTHORITATIVE CLAIM ORDER. Funding and every
    // reservation terminal operation serialize on the escrow row first.
    // A loser cannot debit money, confirm a terminal reservation, or leave
    // a partial economic mutation. Any later failure rolls the claim back.
    const cedi = escrow.currency === 'GHS';
    const amount = cedi ? 0 : Number(escrow.amountUsdc);
    const fee = cedi ? 0 : Number(escrow.feeUsdc);
    const total = _round6(amount + fee);

    const claim = await tx.smartEscrow.updateMany({
        where: { id: escrowId, status: 'DRAFT', payerId },
        data: {
            status: 'FUNDED',
            ...(cedi ? { fundingSource: ghsPostings.FUNDING_SOURCE.GHS_WALLET } : {}),
            fundedAt: new Date(),
            // A booking escrow must outlive the trip it pays for: the caller may
            // pin the funded expiry past departure (transit wallet pay).
            expiresAt: fundedExpiresAt || new Date(Date.now() + fundedExpiryDays * DAY_MS),
            fundTxHash: reference
        }
    });
    if (claim.count !== 1) {
        const current = await tx.smartEscrow.findUnique({ where: { id: escrowId }, select: { status: true } });
        const err = new Error(`Escrow cannot be funded from status ${current?.status || 'UNKNOWN'}.`);
        err.code = current?.status === 'FUNDED' ? 'ESCROW_ALREADY_FUNDED' : 'ESCROW_STATE_CHANGED';
        throw err;
    }

    // Reservation confirmation is authoritative, not a best-effort tail
    // update. Holding the escrow claim blocks cancellation/check-in/no-show
    // on this aggregate while PENDING converges to CONFIRMED. A terminal or
    // mismatched reservation aborts and rolls back the escrow claim.
    if (bookingType === 'RESERVATION' && bookingId) {
        await _claimReservationForFundingTx(tx, { bookingId, escrowId });
    }
    if (bookingType === 'TRANSIT' && bookingId) {
        await _claimTransitBookingForFundingTx(tx, { bookingId, escrowId });
    }

    if (cedi) {
        // The guest's cedi wallet into the cedi hold, fee realized in cedis
        // (one balanced GHS posting and the wallet change, ghsEscrowPostings).
        const funded = await ghsPostings.fundGhsEscrowTx(tx, { ...escrow, fundingSource: ghsPostings.FUNDING_SOURCE.GHS_WALLET }, { reference });
        return {
            escrow: await tx.smartEscrow.findUnique({ where: { id: escrowId } }),
            amount: 0,
            fee: 0,
            amountGhs: funded.amount,
            feeGhs: funded.fee,
            ticketId: escrow.ticketId,
        };
    }

    // LIMIT-BASED KYC: paying in USDC needs a verified identity; the cap only
    // opens cedi payments, so a limited account is refused here.
    await require('./kycLimitService').assertFundingAllowedTx(tx, { userId: payerId, currency: 'USDC' });

    const payer = await tx.user.findUnique({ where: { id: payerId }, select: { availableBalance: true } });
    if (!payer) throw new Error('Payer not found.');
    const debit = await tx.user.updateMany({
        where: { id: payerId, availableBalance: { gte: total } },
        data: { availableBalance: { decrement: total } }
    });
    if (debit.count !== 1) {
        const err = new Error(
            `Insufficient balance. Required: ${total.toFixed(6)} USDC (amount + fee), ` +
            `available: ${Number(payer.availableBalance).toFixed(6)} USDC.`
        );
        err.code = 'INSUFFICIENT_BALANCE';
        throw err;
    }

    await tx.user.update({ where: { id: payerId }, data: { escrowLockedBalance: { increment: amount } } });
    await _ensureProfitFeesSingleton(tx);
    await tx.systemProfitFees.update({ where: { id: 1 }, data: { balance: { increment: fee } } });

    // §P.4 AUTHORITATIVE LEDGER — same transaction, fail-closed, same
    // economic identity as the ticket escrow fund path (this escrow row
    // can only ever be funded once):
    //   D user:{payer}:liability  (principal + fee)
    //   C escrow:{escrowId}:locked (principal)
    //   C revenue:fees            (fee realized at lock)
    const posting = await ledger.post(tx, {
        idempotencyKey: `ledger:escrow:fund:${escrowId}`,
        entryType: 'ESCROW_LOCK',
        description: 'Booking escrow funded — principal locked, fee realized',
        reference,
        userId: payerId,
        relatedEntity: 'smartEscrow',
        relatedEntityId: escrowId,
        metadata: { bookingType: bookingType || null, bookingId: bookingId ?? null },
        lines: [
            { account: `user:${payerId}:liability`, debit: _exact(total) },
            { account: `escrow:escrow-${escrowId}:locked`, credit: _exact(amount) },
            // A zero fee (smartEscrowFeePct = 0 is a valid setting) posts
            // no fee line: the ledger refuses zero-value lines.
            ...(fee > 0 ? [{ account: 'revenue:fees', credit: _exact(fee) }] : []),
        ],
    });

    // r25 P0: an exact ledger replay inside an operation that JUST won
    // its own durable state claim is contradictory evidence — abort.
    // NEVER let a replayed ledger identity permit a second economic
    // mutation (the claim above would already have refused the double
    // fund; this makes the invariant explicit and fail-closed).
    if (posting.replayed) {
        const err = new Error('Ledger funding identity already committed — refusing a second economic mutation.');
        err.code = 'LEDGER_REPLAY_IN_CLAIMED_OPERATION';
        throw err;
    }

    // At this point all financial mutations are in the same transaction as
    // the escrow state transition and transaction-history/profit records.
    await tx.transactionHistory.create({
        data: {
            userId: payerId, type: 'TICKET_ESCROW_FUND',
            amountUsdc: -amount, feeUsdc: fee, txHash: reference, status: 'COMPLETED'
        }
    });

    if (fee > 0) {
        await tx.adminProfitLog.create({
            data: { amountUsdc: fee, source: 'SMART_ESCROW_FEE', relatedTxId: `booking_fee_${escrow.ticketId}_${reference}` }
        });
    }

    // Reservation confirmation was claimed before money. Transit keeps its
    // existing convergence contract and is outside the r29 state machine.
    return {
        escrow: await tx.smartEscrow.findUnique({ where: { id: escrowId } }),
        amount,
        fee,
        ticketId: escrow.ticketId
    };
};

// The cedi twin of _fundBookingEscrowTx: same escrow claim, same booking
// claim, then the cedi posting (the payer's cedi wallet debited by price +
// fee, the price held, the fee realized in cedis). The cedi purchase switch
// is read inside this transaction (refused, nothing written, while it is
// off). The caller runs the cedi wallet reconciliation pre-flight before
// opening the transaction, as runDoubleCheck for USDC.
const _fundGhsBookingEscrowTx = async (tx, escrow, {
    escrowId, payerId, bookingType, bookingId, fundedExpiryDays, reference, fundedExpiresAt = null,
}) => {
    await require('./escrowService').assertNativeGhsPurchaseEnabled(tx);
    const postings = _ghs();
    postings.ghsAmountsOf(escrow);
    const claim = await tx.smartEscrow.updateMany({
        where: { id: escrowId, status: 'DRAFT', payerId, currency: GHS },
        data: {
            status: 'FUNDED',
            fundedAt: new Date(),
            expiresAt: fundedExpiresAt || new Date(Date.now() + fundedExpiryDays * DAY_MS),
            fundTxHash: reference,
            fundingSource: postings.FUNDING_SOURCE.GHS_WALLET,
        }
    });
    if (claim.count !== 1) {
        const current = await tx.smartEscrow.findUnique({ where: { id: escrowId }, select: { status: true } });
        const err = new Error(`Escrow cannot be funded from status ${current?.status || 'UNKNOWN'}.`);
        err.code = current?.status === 'FUNDED' ? 'ESCROW_ALREADY_FUNDED' : 'ESCROW_STATE_CHANGED';
        throw err;
    }
    if (bookingType === 'RESERVATION' && bookingId) {
        await _claimReservationForFundingTx(tx, { bookingId, escrowId });
    }
    if (bookingType === 'TRANSIT' && bookingId) {
        await _claimTransitBookingForFundingTx(tx, { bookingId, escrowId });
    }
    // Throws GHS_INSUFFICIENT_BALANCE on a short cedi wallet, rolling the
    // claims back with it.
    const { amount, fee } = await postings.fundGhsEscrowTx(tx, escrow, { reference });
    return {
        escrow: await tx.smartEscrow.findUnique({ where: { id: escrowId } }),
        currency: GHS,
        amount,
        fee,
        ticketId: escrow.ticketId,
    };
};

// Post-commit, non-authoritative: tells the customer their booking is
// confirmed. A provider outage must never roll back a completed financial
// mutation, so failures are logged and swallowed.
const notifyBookingFunded = async (prisma, { bookingType, bookingId }) => {
    const _messagingChannelsService = require('./messagingChannels');

    if (bookingType === 'RESERVATION' && bookingId) {
        // Reservation relation/field names are `customer` and
        // `startDatetime` (not legacy `user` / `reservationTime`). This is
        // post-commit and must never throw a validation error after funding.
        const res = await prisma.reservation.findUnique({ where: { id: bookingId }, include: { customer: true } });
        if (res?.status === 'CONFIRMED' && res.customer?.phoneNumber) {
            _messagingChannelsService.notifyBookingConfirmed(res.businessProfileId, res.customer.phoneNumber, res.id, res.startDatetime).catch(err => logger.error('[MessagingChannels] Error:', err));
        }
    } else if (bookingType === 'TRANSIT' && bookingId) {
        // r27: TransitBooking has no `user` relation (it is `customer`) and
        // TransitTrip has no `scheduledDeparture` (it is `departureAt`) — the
        // old include threw PrismaClientValidationError AFTER the funding
        // transaction had committed, 500ing the route with money already
        // moved. Post-commit lookups must match the real schema.
        const tb = await prisma.transitBooking.findUnique({ where: { id: bookingId }, include: { customer: true, trip: true } });
        if (tb?.status === 'CONFIRMED' && tb.customer?.phoneNumber) {
            _messagingChannelsService.notifyBookingConfirmed(tb.trip?.businessProfileId || tb.businessProfileId, tb.customer.phoneNumber, tb.id, tb.trip?.departureAt || tb.scheduledAt || new Date()).catch(err => logger.error('[MessagingChannels] Error:', err));
        }
    }

};

// 2. FUND BOOKING ESCROW — payer locks USDC.
const fundBookingEscrow = async (prisma, { escrowId, payerId, bookingType, bookingId }) => {
    await runDoubleCheck(prisma, payerId);

    const settings = await prisma.globalSettings.findUnique({ where: { id: 1 } });
    const fundedExpiryDays = settings && settings.escrowFundedExpiryDays != null ? Number(settings.escrowFundedExpiryDays) : 30;
    const reference = randomUUID();

    // The escrow row is claimed inside the transaction and the payer balance is
    // decremented with a conditional predicate. This prevents two escrows from
    // both spending the same available USDC and prevents two fund requests for
    // one booking from both producing financial effects.
    const result = await prisma.$transaction((tx) => _fundBookingEscrowTx(tx, {
        escrowId, payerId, bookingType, bookingId, fundedExpiryDays, reference,
    }));

    // Notifications are deliberately post-commit and non-authoritative.
    await notifyBookingFunded(prisma, { bookingType, bookingId });

    return { success: true, escrow: result.escrow, reference };
};

// 3. RELEASE BOOKING ESCROW — Full release to business on check-in/completion.
const RELEASE_CLAIMABLE = ['FUNDED', 'IN_PROGRESS', 'PENDING_SETTLEMENT'];

// Transaction-aware core. Reservation lifecycle orchestration composes this
// with its own state CAS so booking state and custody move in one commit.
const _releaseBookingEscrowTx = async (tx, { escrowId, reference }) => {
    const escrow = await tx.smartEscrow.findUnique({ where: { id: escrowId } });
    if (!escrow) throw new Error('Escrow not found.');
    const amount = Number(escrow.amountUsdc);

    const claim = await tx.smartEscrow.updateMany({
        where: { id: escrowId, status: { in: RELEASE_CLAIMABLE } },
        data: { status: 'SETTLED', settledAt: new Date(), releaseTxHash: reference }
    });
    if (claim.count === 0) throw _escrowError('ESCROW_ALREADY_FINALIZED');
    if (escrow.currency === 'GHS') {
        // The cedi hold to the hotel's cedi wallet.
        await ghsPostings.releaseGhsEscrowTx(tx, escrow, { fromDispute: false, finalStatus: 'SETTLED', reference });
        return await tx.smartEscrow.findUnique({ where: { id: escrowId } });
    }

    const debit = await tx.user.updateMany({
        where: { id: escrow.payerId, escrowLockedBalance: { gte: amount } },
        data: { escrowLockedBalance: { decrement: amount } }
    });
    if (debit.count !== 1) throw _escrowError('ESCROW_BALANCE_INSUFFICIENT');
    await tx.user.update({ where: { id: escrow.payeeId }, data: { availableBalance: { increment: amount } } });

    await ledger.post(tx, {
        idempotencyKey: `ledger:escrow:release:${escrowId}:SETTLED`,
        entryType: 'ESCROW_RELEASE',
        description: 'Booking escrow released to payee on settlement',
        reference,
        userId: escrow.payeeId,
        relatedEntity: 'smartEscrow',
        relatedEntityId: escrowId,
        lines: [
            { account: `escrow:escrow-${escrowId}:locked`, debit: _exact(amount) },
            { account: `user:${escrow.payeeId}:liability`, credit: _exact(amount) },
        ],
    });
    await tx.transactionHistory.create({
        data: { userId: escrow.payeeId, type: 'TICKET_ESCROW_RELEASE', amountUsdc: amount, feeUsdc: 0, txHash: reference, status: 'COMPLETED' }
    });
    return await tx.smartEscrow.findUnique({ where: { id: escrowId } });
};

const releaseBookingEscrow = async (prisma, { escrowId }) => {
    const reference = randomUUID();
    const updated = await prisma.$transaction((tx) =>
        _releaseBookingEscrowTx(tx, { escrowId, reference }));
    return { success: true, escrow: updated, reference };
};

// 4. REFUND BOOKING ESCROW — Full refund to customer on cancellation.
//
// r27: the economic core is exposed as a transaction-aware primitive
// (_refundBookingEscrowTx) so cancellation orchestrations can compose the
// refund atomically with their own booking/state mutations. The public
// refundBookingEscrow keeps its historical standalone contract (opens its own
// transaction, same return shape).
const REFUND_CLAIMABLE = ['FUNDED', 'IN_PROGRESS', 'PENDING_SETTLEMENT'];

// refundFee (services/feeRefundPolicy): the Azaman fee realized at funding
// is given back too, in the same transaction: the profit bucket, the revenue
// ledger line, the profit log and the payer's history all reverse it. If the
// profit bucket no longer holds the fee (it was withdrawn), the refund still
// goes through with the price; the fee is recorded as owed
// (feeRefundOwedUsdc on the history row and the returned escrow) and an OPEN
// FEE_REFUND_OWED item is put on the reconciliation queue for the team to
// pay. A refund is never blocked by the fee.
//
// Lock order matches funding: the payer's row, then the profit bucket.
const _refundBookingEscrowTx = async (tx, { escrowId, reference, refundFee = false }) => {
    const claimable = REFUND_CLAIMABLE;

        const escrow = await tx.smartEscrow.findUnique({ where: { id: escrowId } });
        if (!escrow) throw new Error('Escrow not found.');
        const amount = Number(escrow.amountUsdc);
        const fee = Number(escrow.feeUsdc || 0);

        const claim = await tx.smartEscrow.updateMany({
            where: { id: escrowId, status: { in: claimable } },
            data: { status: 'REFUNDED', refundedAt: new Date(), refundTxHash: reference }
        });
        if (claim.count === 0) throw _escrowError('ESCROW_ALREADY_FINALIZED');
        if (escrow.currency === 'GHS') {
            const out = await _refundGhsBookingTx(tx, escrow, { reference, refundFee });
            const refunded = await tx.smartEscrow.findUnique({ where: { id: escrowId } });
            return refunded && Object.assign(refunded, out);
        }

        // Guarded, atomic refund of the price: the locked principal moves to
        // the payer's available balance in ONE conditional statement — a
        // short bucket can never go negative and never credits the payer.
        // The payer's row is locked first, as funding does.
        const debit = await tx.user.updateMany({
            where: { id: escrow.payerId, escrowLockedBalance: { gte: amount } },
            data: { escrowLockedBalance: { decrement: amount }, availableBalance: { increment: amount } }
        });
        if (debit.count !== 1) throw _escrowError('ESCROW_BALANCE_INSUFFICIENT');

        // The fee, when it comes back: taken out of the profit bucket by a
        // guarded decrement (the bucket can never go negative), then
        // credited to the payer.
        let feeBack = 0;
        let feeOwed = 0;
        if (refundFee && fee > 0) {
            await _ensureProfitFeesSingleton(tx);
            const taken = await tx.systemProfitFees.updateMany({
                where: { id: 1, balance: { gte: fee } },
                data: { balance: { decrement: fee } },
            });
            if (taken.count === 1) {
                feeBack = fee;
                await tx.user.update({
                    where: { id: escrow.payerId },
                    data: { availableBalance: { increment: new Prisma.Decimal(escrow.feeUsdc) } },
                });
            } else {
                feeOwed = fee;
            }
        }
        // Exact: the price plus the fee as decimals (no float rounding), so
        // the ledger balances to the last of its 8 decimals. Without a fee
        // the credit is the price, exactly as before.
        const credited = feeBack > 0
            ? new Prisma.Decimal(escrow.amountUsdc).add(new Prisma.Decimal(escrow.feeUsdc))
            : amount;

        // §P.4 AUTHORITATIVE LEDGER — same economic identity as the ticket
        // escrow refund:
        //   D escrow:{id}:locked / C user:{payer}:liability
        // and, when the fee comes back, the fee's revenue reversed:
        //   D revenue:fees / C user:{payer}:liability
        await ledger.post(tx, {
            idempotencyKey: `ledger:escrow:refund:${escrowId}:REFUNDED`,
            entryType: 'ESCROW_REFUND',
            description: feeBack > 0
                ? 'Booking escrow refunded to payer with the Azaman fee (the business cancelled)'
                : 'Booking escrow refunded to payer on cancellation',
            reference,
            userId: escrow.payerId,
            relatedEntity: 'smartEscrow',
            relatedEntityId: escrowId,
            lines: [
                { account: `escrow:escrow-${escrowId}:locked`, debit: _exact(amount) },
                ...(feeBack > 0 ? [{ account: 'revenue:fees', debit: _exact(new Prisma.Decimal(escrow.feeUsdc)) }] : []),
                { account: `user:${escrow.payerId}:liability`, credit: _exact(credited) },
            ],
        });
        if (feeBack > 0) {
            // The fee's profit entry, reversed (same source, negative).
            await tx.adminProfitLog.create({
                data: { amountUsdc: -feeBack, source: 'SMART_ESCROW_FEE', relatedTxId: `booking_fee_refund_${escrowId}` }
            });
        }
        await tx.transactionHistory.create({
            data: {
                userId: escrow.payerId, type: 'TICKET_ESCROW_REFUND', amountUsdc: credited, feeUsdc: 0, txHash: reference, status: 'COMPLETED',
                ...(refundFee && fee > 0 ? { metadata: { priceUsdc: amount, feeRefundedUsdc: feeBack, feeRefundOwedUsdc: feeOwed } } : {}),
            }
        });
        if (feeOwed > 0) {
            // On the team's queue until the customer is paid the fee. Never
            // throws (savepoint-guarded): the refund stands either way.
            const { recordReconciliationExceptionLoud } = require('./reconciliationExceptionService');
            await recordReconciliationExceptionLoud(tx, {
                entityType: 'BOOKING_FEE_REFUND',
                entityId: escrowId,
                reference,
                reason: 'FEE_REFUND_OWED',
                details: {
                    payerId: escrow.payerId,
                    feeUsdc: _exact(new Prisma.Decimal(escrow.feeUsdc)),
                    action: 'The business cancelled and the profit bucket could not cover the fee. Pay the customer the fee, then resolve this.',
                },
            });
        }
        const refunded = await tx.smartEscrow.findUnique({ where: { id: escrowId } });
        return refunded && Object.assign(refunded, { feeRefundedUsdc: feeBack, feeRefundOwedUsdc: feeOwed });
};

const refundBookingEscrow = async (prisma, { escrowId, refundFee = false }) => {
    const reference = randomUUID();
    const updated = await prisma.$transaction((tx) => _refundBookingEscrowTx(tx, { escrowId, reference, refundFee }));
    return { success: true, escrow: updated, reference };
};

// 5. SPLIT-RELEASE FUNDED ESCROW — The no-show penalty primitive.
// bookingOutcome: 'NO_SHOW' (default) or 'CANCELLED_CUSTOMER' (a guest's late
// cancellation under the hotel's terms). maxPct caps a percentage penalty: the
// historical 50% (MAX_PENALTY_PCT) unless the caller passes the share the
// guest agreed to (services/stayPenaltyTerms, already within the platform limit).
const _splitReleaseFundedEscrowTx = async (tx, {
    escrowId, penaltyPct, penaltyFlatUsdc, reason, bookingType, bookingId,
    releaseRef, refundRef, reservationClaimWhere = {},
    maxPct = MAX_PENALTY_PCT, bookingOutcome = 'NO_SHOW',
}) => {
    const lateCancel = bookingOutcome === 'CANCELLED_CUSTOMER';
    const claimable = ['FUNDED', 'IN_PROGRESS', 'PENDING_SETTLEMENT'];

    const penaltyConfig = () => {
        let penaltyAmount;
        const source = penaltyFlatUsdc != null && penaltyFlatUsdc > 0 ? 'flat' : 'pct';
        if (source === 'flat') return { source, value: Number(penaltyFlatUsdc) };
        if (penaltyPct != null && penaltyPct > 0) {
            return { source, value: Math.min(Number(penaltyPct), Math.min(Math.max(Number(maxPct) || 0, 0), 1)) };
        }
        throw new Error('Either penaltyPct or penaltyFlatUsdc must be a positive value.');
    };
    const escrow = await tx.smartEscrow.findUnique({ where: { id: escrowId } });
    if (!escrow) throw new Error('Escrow not found.');
    if (isGhsEscrow(escrow) && bookingType === 'TRANSIT') {
        return _splitGhsFundedEscrowTx(tx, escrow, {
            penaltyPct, maxPct, reason, bookingType, bookingId, releaseRef, refundRef, lateCancel,
        });
    }
    const config = penaltyConfig();

    if (escrow.currency === 'GHS') {
        return _splitGhsBookingTx(tx, {
            escrow, config, reason, bookingType, bookingId, releaseRef, refundRef,
            reservationClaimWhere, lateCancel, claimable,
        });
    }
    const principal = Number(escrow.amountUsdc);
    const penaltyAmountRaw = config.source === 'flat'
        ? Math.min(config.value, principal)
        : _round6(principal * config.value);
    const penaltyAmount = Math.min(_round6(penaltyAmountRaw), principal);
    const refundAmount = _round6(principal - penaltyAmount);

    const claim = await tx.smartEscrow.updateMany({
        where: { id: escrowId, status: { in: claimable } },
        data: { status: 'RELEASED', settledAt: new Date(), releaseTxHash: releaseRef, refundTxHash: refundRef }
    });
    if (claim.count === 0) throw _escrowError('ESCROW_ALREADY_FINALIZED');

    // Guarded, atomic principal drain — the full principal leaves the
    // payer's escrow bucket only if the bucket still holds it.
    const debit = await tx.user.updateMany({
        where: { id: escrow.payerId, escrowLockedBalance: { gte: principal } },
        data: { escrowLockedBalance: { decrement: principal } }
    });
    if (debit.count !== 1) throw _escrowError('ESCROW_BALANCE_INSUFFICIENT');

    // §P.4 AUTHORITATIVE LEDGER — no-show penalty split, one balanced
    // posting in the same transaction. The penalty and refund shares sum
    // to the principal exactly, so no rounding dust can remain:
    //   D escrow:{id}:locked      (full principal leaves escrow holding)
    //   C user:{payee}:liability  (penalty share)
    //   C user:{payer}:liability  (refund share)
    // Zero-share lines are omitted (a zero-value line would be rejected).
    const splitLines = [
        { account: `escrow:escrow-${escrowId}:locked`, debit: _exact(principal) },
    ];
    if (penaltyAmount > 0) splitLines.push({ account: `user:${escrow.payeeId}:liability`, credit: _exact(penaltyAmount) });
    if (refundAmount > 0) splitLines.push({ account: `user:${escrow.payerId}:liability`, credit: _exact(refundAmount) });
    await ledger.post(tx, {
        idempotencyKey: `ledger:escrow:split-release:${escrowId}`,
        entryType: 'ESCROW_RELEASE',
        description: `${lateCancel ? 'Late cancellation' : 'No-show penalty'} split — ${_exact(penaltyAmount)} penalty to payee, ${_exact(refundAmount)} refunded to payer`,
        reference: releaseRef,
        userId: escrow.payerId,
        relatedEntity: 'smartEscrow',
        relatedEntityId: escrowId,
        metadata: { reason: reason || null, penaltyAmount, refundAmount, bookingType: bookingType || null, bookingId: bookingId ?? null },
        lines: splitLines,
    });

    if (penaltyAmount > 0) {
        await tx.user.update({ where: { id: escrow.payeeId }, data: { availableBalance: { increment: penaltyAmount } } });
        await tx.transactionHistory.create({
            data: { userId: escrow.payeeId, type: 'TICKET_ESCROW_RELEASE', amountUsdc: penaltyAmount, feeUsdc: 0, txHash: releaseRef, status: 'COMPLETED' }
        });
    }
    if (refundAmount > 0) {
        await tx.user.update({ where: { id: escrow.payerId }, data: { availableBalance: { increment: refundAmount } } });
        await tx.transactionHistory.create({
            data: { userId: escrow.payerId, type: 'TICKET_ESCROW_REFUND', amountUsdc: refundAmount, feeUsdc: 0, txHash: refundRef, status: 'COMPLETED' }
        });
    }

    if (bookingType === 'RESERVATION' && bookingId) {
        // r29: reservation lifecycle is a single authoritative claim. A
        // cancellation or check-in that wins CONFIRMED first makes this CAS
        // fail, rolling back escrow, balances, ledger and history together.
        const bookingClaim = lateCancel
            ? await tx.reservation.updateMany({
                where: { ...reservationClaimWhere, id: bookingId, status: { in: ['PENDING', 'CONFIRMED'] } },
                data: { status: 'CANCELLED_CUSTOMER', cancelledAt: new Date(), penaltyChargedAt: new Date(), penaltyAmountUsdc: penaltyAmount },
            })
            : await tx.reservation.updateMany({
                where: { ...reservationClaimWhere, id: bookingId, status: 'CONFIRMED' },
                data: { status: 'NO_SHOW', penaltyChargedAt: new Date(), penaltyAmountUsdc: penaltyAmount }
            });
        if (bookingClaim.count === 0) {
            // A late cancellation that lost a race (a check-in, a no-show) answers
            // as the full-refund path does: a state conflict, not a server fault.
            if (lateCancel) throw Object.assign(new Error('BOOKING_NO_LONGER_CANCELLABLE'), { code: 'RESERVATION_STATE_CONFLICT' });
            throw new Error('BOOKING_NO_LONGER_CONFIRMED');
        }
    } else if (bookingType === 'TRANSIT' && bookingId) {
        // r28 / P0-B race hardening: this used to be an unguarded
        // updateMany on the booking id — a racing cancellation that won
        // the booking's economic claim could be silently overwritten to
        // NO_SHOW here. The CAS below claims ONLY the authoritative
        // no-show pre-state (CONFIRMED): if a cancellation won, this
        // whole split rolls back (escrow restored, no penalty/refund,
        // no ledger posting) and the cancellation's economics stand.
        const bookingClaim = await tx.transitBooking.updateMany({
            where: { id: bookingId, status: 'CONFIRMED' },
            data: { status: 'NO_SHOW', penaltyChargedAt: new Date(), penaltyAmountUsdc: penaltyAmount }
        });
        if (bookingClaim.count === 0) {
            throw new Error('BOOKING_NO_LONGER_CONFIRMED');
        }
    }

    return {
        escrow: await tx.smartEscrow.findUnique({ where: { id: escrowId } }),
        penaltyAmount,
        refundAmount
    };
};

// The cedi no-show split: a percentage of the held cedis to the operator, the
// rest back to the passenger, from the funded hold, in one posting. A flat
// penalty is a USDC amount and never applies to a cedi seat; only a
// percentage does (capped like the USDC path). A cedi stay splits through
// _splitGhsBookingTx below.
const _splitGhsFundedEscrowTx = async (tx, escrow, {
    penaltyPct, maxPct, reason, bookingType, bookingId, releaseRef, refundRef, lateCancel,
}) => {
    if (bookingType !== 'TRANSIT' || lateCancel) throw _escrowError('GHS_SPLIT_UNSUPPORTED');
    const cap = Math.min(Math.max(Number(maxPct) || 0, 0), 1);
    const pct = penaltyPct != null && Number(penaltyPct) > 0 ? Math.min(Number(penaltyPct), cap) : null;
    if (pct == null) throw new Error('A cedi no-show penalty must be a percentage.');
    const claim = await tx.smartEscrow.updateMany({
        where: { id: escrow.id, status: { in: ['FUNDED', 'IN_PROGRESS', 'PENDING_SETTLEMENT'] } },
        data: { status: 'RELEASED', settledAt: new Date(), releaseTxHash: releaseRef, refundTxHash: refundRef }
    });
    if (claim.count === 0) throw _escrowError('ESCROW_ALREADY_FINALIZED');
    const out = await _ghs().splitLockedGhsEscrowTx(tx, escrow, {
        penaltyPct: pct, releaseRef, refundRef, reason: reason || null, bookingId: bookingId ?? null,
    });
    if (bookingId) {
        const bookingClaim = await tx.transitBooking.updateMany({
            where: { id: bookingId, status: 'CONFIRMED' },
            data: { status: 'NO_SHOW', penaltyChargedAt: new Date(), penaltyAmountGhs: out.penaltyAmount },
        });
        if (bookingClaim.count === 0) throw new Error('BOOKING_NO_LONGER_CONFIRMED');
    }
    return {
        escrow: await tx.smartEscrow.findUnique({ where: { id: escrow.id } }),
        currency: GHS,
        penaltyAmount: out.penaltyAmount.toFixed(2),
        refundAmount: out.refundAmount.toFixed(2),
    };
};

const splitReleaseFundedEscrow = async (prisma, args) => {
    const releaseRef = randomUUID();
    const refundRef = randomUUID();
    const result = await prisma.$transaction((tx) =>
        _splitReleaseFundedEscrowTx(tx, { ...args, releaseRef, refundRef }));
    return { success: true, escrow: result.escrow, penaltyAmount: result.penaltyAmount, refundAmount: result.refundAmount, reference: releaseRef };
};

// 6. PROCESS BUSINESS NO-SHOW — when the business defaults (cancelled trip,
//    closed hotel, etc.). Full refund to customer + optional business penalty.
//    This is the bidirectional penalty from master spec PART 5.4.
const processBusinessNoShow = async (prisma, {
    escrowId, bookingType, bookingId, businessProfileId, reason
}) => {
    const { processBusinessNoShow: _processBusinessNoShow } = require('./penaltyPolicyService');
    return _processBusinessNoShow(prisma, {
        escrowId, bookingType, bookingId, businessProfileId, reason
    });
};


// ── Cedi stays (2026-12-08) ──────────────────────────────────────────────────
const ghsPostings = require('./ghsEscrowPostings');
const _ghsWallet = (userId) => `ghs:user:${userId}:liability`;

// REFUND of a cedi booking hold, the claim already taken. The fee comes back
// when the caller's policy says so (refundFee) and the cedi fee revenue
// covers it; otherwise it is recorded as owed (as for USDC).
const _refundGhsBookingTx = async (tx, escrow, { reference, refundFee }) => {
    const { amount, fee } = ghsPostings.ghsAmountsOf(escrow);
    const hold = ghsPostings.GHS_HOLD_LOCKED(escrow.id);
    const held = await ledger.accountBalance(tx, hold);
    if (!new Prisma.Decimal(held.balance).eq(amount)) throw _escrowError('ESCROW_BALANCE_INSUFFICIENT');
    let feeBack = new Prisma.Decimal(0);
    let feeOwed = new Prisma.Decimal(0);
    if (refundFee && fee.gt(0)) {
        const revenue = await ledger.accountBalance(tx, ghsPostings.GHS_FEE_REVENUE);
        if (new Prisma.Decimal(revenue.balance).gte(fee)) feeBack = fee; else feeOwed = fee;
    }
    const credited = amount.add(feeBack);
    const posted = await ledger.post(tx, {
        idempotencyKey: `ledger:escrow:refund:${escrow.id}:REFUNDED`,
        entryType: 'ESCROW_REFUND',
        description: feeBack.gt(0)
            ? 'Cedi booking refunded to the customer with the Azaman fee (the business cancelled)'
            : 'Cedi booking refunded to the customer on cancellation',
        reference,
        userId: escrow.payerId,
        relatedEntity: 'smartEscrow',
        relatedEntityId: escrow.id,
        metadata: { currency: 'GHS' },
        lines: [
            { account: hold, debit: amount.toFixed(2) },
            ...(feeBack.gt(0) ? [{ account: ghsPostings.GHS_FEE_REVENUE, debit: feeBack.toFixed(2) }] : []),
            { account: _ghsWallet(escrow.payerId), credit: credited.toFixed(2) },
        ],
    });
    if (posted && posted.replayed) throw _escrowError('LEDGER_REPLAY_IN_CLAIMED_OPERATION');
    await tx.user.update({ where: { id: escrow.payerId }, data: { nativeGhsBalance: { increment: credited } } });
    await tx.transactionHistory.create({
        data: {
            userId: escrow.payerId, type: 'TICKET_ESCROW_REFUND', amountUsdc: 0, feeUsdc: 0,
            amountGhs: credited, settlementCurrency: 'GHS', txHash: reference, status: 'COMPLETED',
            metadata: { asset: 'GHS', escrowId: escrow.id, priceGhs: amount.toFixed(2), feeRefundedGhs: feeBack.toFixed(2), feeRefundOwedGhs: feeOwed.toFixed(2) },
        },
    });
    if (feeOwed.gt(0)) {
        const { recordReconciliationExceptionLoud } = require('./reconciliationExceptionService');
        await recordReconciliationExceptionLoud(tx, {
            entityType: 'BOOKING_FEE_REFUND',
            entityId: escrow.id,
            reference,
            reason: 'FEE_REFUND_OWED',
            details: {
                payerId: escrow.payerId,
                currency: 'GHS',
                feeGhs: feeOwed.toFixed(2),
                action: 'The business cancelled a cedi booking and the cedi fee revenue could not cover the fee. Pay the guest the fee in cedis, then resolve this.',
            },
        });
    }
    return { feeRefundedGhs: feeBack.toFixed(2), feeRefundOwedGhs: feeOwed.toFixed(2), creditedGhs: credited.toFixed(2), feeRefundedUsdc: 0, feeRefundOwedUsdc: 0 };
};

// The no-show or late-cancel split of a cedi stay, from the held cedis: the
// hotel's share (the agreed percentage of the price, half up to the pesewa)
// to its cedi wallet, the rest back to the guest's. The two add up to the
// price exactly. The fee was realized at funding and stays realized.
const _splitGhsBookingTx = async (tx, {
    escrow, config, reason, bookingType, bookingId, releaseRef, refundRef,
    reservationClaimWhere, lateCancel, claimable,
}) => {
    if (config.source === 'flat') throw new Error('A cedi stay takes a percentage penalty only.');
    const { amount } = ghsPostings.ghsAmountsOf(escrow);
    const penalty = amount.times(new Prisma.Decimal(String(config.value))).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
    const penaltyGhs = penalty.gt(amount) ? amount : penalty;
    const refundGhs = amount.minus(penaltyGhs);

    const claim = await tx.smartEscrow.updateMany({
        where: { id: escrow.id, status: { in: claimable } },
        data: { status: 'RELEASED', settledAt: new Date(), releaseTxHash: releaseRef, refundTxHash: refundRef },
    });
    if (claim.count === 0) throw _escrowError('ESCROW_ALREADY_FINALIZED');
    const hold = ghsPostings.GHS_HOLD_LOCKED(escrow.id);
    const held = await ledger.accountBalance(tx, hold);
    if (!new Prisma.Decimal(held.balance).eq(amount)) throw _escrowError('ESCROW_BALANCE_INSUFFICIENT');
    const lines = [{ account: hold, debit: amount.toFixed(2) }];
    if (penaltyGhs.gt(0)) lines.push({ account: _ghsWallet(escrow.payeeId), credit: penaltyGhs.toFixed(2) });
    if (refundGhs.gt(0)) lines.push({ account: _ghsWallet(escrow.payerId), credit: refundGhs.toFixed(2) });
    const posted = await ledger.post(tx, {
        idempotencyKey: `ledger:escrow:split-release:${escrow.id}`,
        entryType: 'ESCROW_RELEASE',
        description: `${lateCancel ? 'Late cancellation' : 'No-show penalty'} split of a cedi stay — GHS ${penaltyGhs.toFixed(2)} to the hotel, GHS ${refundGhs.toFixed(2)} back to the guest`,
        reference: releaseRef,
        userId: escrow.payerId,
        relatedEntity: 'smartEscrow',
        relatedEntityId: escrow.id,
        metadata: { reason: reason || null, currency: 'GHS', penaltyGhs: penaltyGhs.toFixed(2), refundGhs: refundGhs.toFixed(2), bookingType: bookingType || null, bookingId: bookingId ?? null },
        lines,
    });
    if (posted && posted.replayed) throw _escrowError('LEDGER_REPLAY_IN_CLAIMED_OPERATION');
    const history = (userId, type, amountGhs, txHash) => tx.transactionHistory.create({
        data: { userId, type, amountUsdc: 0, feeUsdc: 0, amountGhs, settlementCurrency: 'GHS', txHash, status: 'COMPLETED', metadata: { asset: 'GHS', escrowId: escrow.id } },
    });
    if (penaltyGhs.gt(0)) {
        await tx.user.update({ where: { id: escrow.payeeId }, data: { nativeGhsBalance: { increment: penaltyGhs } } });
        await history(escrow.payeeId, 'TICKET_ESCROW_RELEASE', penaltyGhs, releaseRef);
    }
    if (refundGhs.gt(0)) {
        await tx.user.update({ where: { id: escrow.payerId }, data: { nativeGhsBalance: { increment: refundGhs } } });
        await history(escrow.payerId, 'TICKET_ESCROW_REFUND', refundGhs, refundRef);
    }
    if (bookingType === 'RESERVATION' && bookingId) {
        const now = new Date();
        const bookingClaim = lateCancel
            ? await tx.reservation.updateMany({
                where: { ...reservationClaimWhere, id: bookingId, status: { in: ['PENDING', 'CONFIRMED'] } },
                data: { status: 'CANCELLED_CUSTOMER', cancelledAt: now, penaltyChargedAt: now, penaltyAmountGhs: penaltyGhs },
            })
            : await tx.reservation.updateMany({
                where: { ...reservationClaimWhere, id: bookingId, status: 'CONFIRMED' },
                data: { status: 'NO_SHOW', penaltyChargedAt: now, penaltyAmountGhs: penaltyGhs },
            });
        if (bookingClaim.count === 0) {
            if (lateCancel) throw Object.assign(new Error('BOOKING_NO_LONGER_CANCELLABLE'), { code: 'RESERVATION_STATE_CONFLICT' });
            throw new Error('BOOKING_NO_LONGER_CONFIRMED');
        }
    }
    return {
        escrow: await tx.smartEscrow.findUnique({ where: { id: escrow.id } }),
        penaltyAmount: 0,
        refundAmount: 0,
        penaltyAmountGhs: penaltyGhs.toFixed(2),
        refundAmountGhs: refundGhs.toFixed(2),
    };
};

module.exports = {
    TRANSIT_FUNDABLE_PRE_TERMINAL, createBookingEscrow, fundBookingEscrow, releaseBookingEscrow,
    bookingEscrowFee, notifyBookingFunded, _createBookingEscrowTx, _fundBookingEscrowTx,
    refundBookingEscrow, splitReleaseFundedEscrow, processBusinessNoShow,
    _refundBookingEscrowTx, _releaseBookingEscrowTx,
    _splitReleaseFundedEscrowTx, REFUND_CLAIMABLE, RELEASE_CLAIMABLE,
    MAX_PENALTY_PCT, BOOKING_ESCROW_FEE_PCT, isGhsEscrow
};