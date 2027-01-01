// controllers/reservationController.js
// =============================================================================
// RESERVATION SYSTEM (2026-06-24)
// Customer-facing: create + list + cancel reservations.
// Business-facing: confirm, check-in, check-out, list incoming.
// NEVER moves USDC — escrow integration uses existing escrowService.
// =============================================================================

const logger = require('../src/config/logger');
const { emitWebhookEvent } = require('../services/webhookEmitter');
const crypto = require('crypto');
const { newBillNumber } = require('../services/billNumber');
const { Prisma } = require('@prisma/client');
const reservationLifecycle = require('../services/reservationLifecycleService');
const notices = require('../services/reservationNotices');
const offers = require('../services/reservationOffers');
const view = require('../services/reservationView');
const { findOverlappingStay, lockStayCalendar } = require('../services/hotelRoomAvailability');

/** A check-in or check-out answer: a day stay says so, with its hours. */
const withDayHours = (r) => (r && r.dayStay ? { ...r, ...view.stayKind(r) } : r);

function genRef(prisma) {
    return newBillNumber((reservationRef) => prisma.reservation.findUnique({ where: { reservationRef }, select: { id: true } }));
}

async function _getBiz(prisma, bizId) {
    const biz = await prisma.businessProfile.findUnique({ where: { bizId } });
    if (!biz || biz.isSuspended) throw Object.assign(new Error('Business not found.'), { status: 404 });
    return biz;
}

// ── POST /api/reservations — customer creates reservation ────────────────────
exports.createReservation = async (req, res) => {
    const prisma = req.app.get('prisma');
    let requestIdentity = null;
    try {
        const customerId = req.user.id;
        const {
            bizId, locationId, serviceItemId,
            startDatetime, endDatetime, partySize,
            amountUsdc, depositUsdc,
            cancellationPolicy, customerNotes,
        } = req.body;

        if (!bizId)          return res.status(400).json({ success: false, message: 'bizId is required.' });
        if (!startDatetime)  return res.status(400).json({ success: false, message: 'startDatetime is required.' });
        if (!endDatetime)    return res.status(400).json({ success: false, message: 'endDatetime is required.' });
        let amount, deposit;
        // A hotel stay priced in cedis (set only by the hotel adapter, from
        // the server's own pricing: controllers/hotelMarketplaceController).
        const cediAmount = res.locals && typeof res.locals.stayCediAmount === 'string' ? res.locals.stayCediAmount : null;
        try {
            amount = new Prisma.Decimal(amountUsdc);
            deposit = new Prisma.Decimal(depositUsdc == null ? 0 : depositUsdc);
        } catch (_) {
            return res.status(400).json({ success: false, message: 'Invalid monetary amount.' });
        }
        if (!amount.isFinite() || (cediAmount ? amount.lt(0) : amount.lte(0)) || amount.decimalPlaces() > 8 ||
            !deposit.isFinite() || deposit.lt(0) || deposit.decimalPlaces() > 8)
            return res.status(400).json({ success: false, message: 'Amounts must be nonnegative with at most 8 decimal places; amountUsdc must be positive.' });

        // A room for the day, said by the hotel adapter in the same way.
        const dayStay = Boolean(res.locals && res.locals.hotelDayStay === true);
        const start = new Date(startDatetime);
        const end   = new Date(endDatetime);
        if (isNaN(start.getTime()) || isNaN(end.getTime()) || end <= start)
            return res.status(400).json({ success: false, message: 'endDatetime must be after startDatetime.' });

        const biz = await _getBiz(prisma, bizId);
        // A hotel's price and room come from the hotel (its booking route sets
        // them here), never from the request body.
        const hotel = view.isHotel(biz);
        if (hotel && !(res.locals && res.locals.hotelStayPriced === true)) {
            return res.status(409).json({ success: false, code: 'CHOOSE_A_ROOM', message: 'Choose a room on the hotel\'s page to book a stay.' });
        }

        // Canonical payload identity is durable across request timeouts and restarts.
        // Legacy clients without a key deduplicate identical requests. To intentionally
        // rebook after cancelling an identical slot, send a fresh Idempotency-Key.
        const fingerprint = crypto.createHash('sha256').update(JSON.stringify({
            businessProfileId: biz.id, customerId, locationId: locationId || null,
            serviceItemId: serviceItemId || null, start: start.toISOString(), end: end.toISOString(),
            partySize: parseInt(partySize, 10) || 1, amount: amount.toFixed(8), deposit: deposit.toFixed(8),
            ...(cediAmount ? { amountGhs: cediAmount } : {}),
            // Only when true: a retry of a request made before keeps its mark.
            ...(dayStay ? { dayStay } : {}),
            cancellationPolicy: cancellationPolicy || null, customerNotes: customerNotes || null,
        })).digest('hex');
        const suppliedKey = req.headers?.['idempotency-key'] || req.get?.('Idempotency-Key');
        if (suppliedKey && (typeof suppliedKey !== 'string' || suppliedKey.length > 128))
            return res.status(400).json({ success: false, message: 'Idempotency-Key must be at most 128 characters.' });
        const clientRequestKey = suppliedKey || `auto:${fingerprint}`;
        requestIdentity = { businessProfileId: biz.id, customerId, clientRequestKey, fingerprint };
        const existing = await prisma.reservation.findUnique({ where: {
            businessProfileId_customerId_clientRequestKey: { businessProfileId: biz.id, customerId, clientRequestKey },
        } });
        if (existing) {
            if (existing.requestFingerprint !== fingerprint)
                return res.status(409).json({ success: false, message: 'Idempotency-Key was already used for a different reservation.' });
            return res.status(200).json({ success: true, reservation: existing, replayed: true });
        }

        // ── Availability conflict check (Phase 2.3) ──────────────────────────
        // Prevent double-booking: reject if an overlapping PENDING/CONFIRMED/
        // CHECKED_IN reservation exists for the same business (+ optional
        // location/service item). A hotel room can be let for the day and for
        // the same night, so there the one rule for rooms decides.
        const conflictWhere = {
            businessProfileId: biz.id,
            status: { in: ['PENDING', 'CONFIRMED', 'CHECKED_IN'] },
            OR: [
                { startDatetime: { lt: end }, endDatetime: { gt: start } },
            ],
        };
        if (locationId) conflictWhere.locationId = locationId;
        if (serviceItemId) conflictWhere.serviceItemId = serviceItemId;

        const clash = hotel
            ? await findOverlappingStay(prisma, { businessProfileId: biz.id, roomId: serviceItemId, start, end, dayStay })
            : null;
        const conflict = hotel
            ? clash && await prisma.reservation.findUnique({ where: { id: clash.id } })
            : await prisma.reservation.findFirst({ where: conflictWhere });
        if (conflict?.clientRequestKey === clientRequestKey && conflict.requestFingerprint === fingerprint &&
            conflict.customerId === customerId) {
            return res.status(200).json({ success: true, reservation: conflict, replayed: true });
        }
        if (conflict) {
            return res.status(409).json({
                success: false,
                ...(hotel ? { code: 'BOOKED' } : {}),
                message: 'This time slot is already booked. Please choose another time.',
                conflict: { id: conflict.id, start: conflict.startDatetime, end: conflict.endDatetime },
            });
        }

        const create = async (db) => db.reservation.create({
            data: {
                reservationRef:    await genRef(db),
                clientRequestKey,
                requestFingerprint: fingerprint,
                businessProfileId: biz.id,
                locationId:        locationId   || null,
                customerId,
                serviceItemId:     serviceItemId || null,
                startDatetime:     start,
                endDatetime:       end,
                ...(dayStay ? { dayStay } : {}),
                partySize:         parseInt(partySize, 10) || 1,
                amountUsdc:        amount,
                depositUsdc:       deposit,
                ...(cediAmount ? { currency: 'GHS', amountGhs: new Prisma.Decimal(cediAmount) } : {}),
                cancellationPolicy: cancellationPolicy || null,
                customerNotes:     customerNotes || null,
                status:            'PENDING',
                // A stay request the hotel must answer by this instant or it is
                // released (services/bookingExpiryService). Other reservation
                // types keep the existing request expiry.
                ...(biz.category === 'HOSPITALITY'
                    ? { expiresAt: await require('../services/bookingExpiryService').stayAcceptDeadline(db, { businessProfileId: biz.id, dayStay, endDatetime: end }) }
                    : {}),
            },
        });

        const reservation = hotel ? await prisma.$transaction(async (tx) => {
            await lockStayCalendar(tx, biz.id);
            const taken = await findOverlappingStay(tx, { businessProfileId: biz.id, roomId: serviceItemId, start, end, dayStay });
            if (taken) return null;
            return create(tx);
        }) : await create(prisma);

        if (!reservation) {
            // A simultaneous retry should get the original response without
            // sending a second webhook or alert to the front desk.
            const saved = await prisma.reservation.findUnique({ where: {
                businessProfileId_customerId_clientRequestKey: { businessProfileId: biz.id, customerId, clientRequestKey },
            } });
            if (saved && saved.requestFingerprint === fingerprint) {
                return res.status(200).json({ success: true, reservation: saved, replayed: true });
            }
            return res.status(409).json({ success: false, code: 'BOOKED', message: 'Another guest just booked this room. Please choose another room.' });
        }

        // Fire-and-forget webhook for reservation creation
        emitWebhookEvent(biz.id, 'reservation.created', {
            reservationId: reservation.id,
            reservationRef: reservation.reservationRef,
            customerId,
            startDatetime: start.toISOString(),
            endDatetime: end.toISOString(),
            ...(dayStay ? { dayStay } : {}),
            partySize: reservation.partySize,
            amountUsdc: reservation.amountUsdc,
        });
        // Whoever can answer hears at once, with the time they have.
        await notices.newRequest(req.app, reservation.id, {
            answerBy: hotel ? reservation.expiresAt : require('../services/reservationWaiting').answerDeadline(reservation, { hotel: false }),
        });

        return res.status(201).json({ success: true, reservation });
    } catch (err) {
        if (err.code === 'P2002' && requestIdentity) {
            const { businessProfileId, customerId, clientRequestKey, fingerprint } = requestIdentity;
            const existing = await prisma.reservation.findUnique({ where: {
                businessProfileId_customerId_clientRequestKey: { businessProfileId, customerId, clientRequestKey },
            } });
            if (existing) {
                if (existing.requestFingerprint !== fingerprint)
                    return res.status(409).json({ success: false, message: 'Idempotency-Key was already used for a different reservation.' });
                return res.status(200).json({ success: true, reservation: existing, replayed: true });
            }
        }
        if (err.code === 'P2002' || (err.code === 'P2004' && String(err.message).includes('reservation_'))) {
            return res.status(409).json({ success: false, message: 'This time slot is already booked. Please choose another time.' });
        }
        const code = err.status || 500;
        return res.status(code).json({ success: false, message: err.message });
    }
};

/**
 * What the guest's own answers add: other dates waiting for their yes or no
 * (null when none), and a hotel's check-in and check-out times ("14:00", or
 * null when the hotel never said; a day stay's own hours), and whether the stay
 * is for the day or the night. The business's settings stay out of it.
 */
const forGuest = (r) => {
    const { businessMeta, ...business } = r.businessProfile || {};
    return {
        ...r, businessProfile: business, otherDates: view.otherDatesOf(r),
        ...view.kindOf(r, view.isHotel(business)), ...view.guestTimes(r, { businessMeta }),
    };
};

// ── GET /api/reservations/me — customer's own reservations ──────────────────
exports.listMyReservations = async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        const customerId = req.user.id;
        const { status, limit, cursor } = req.query;
        const take = Math.min(parseInt(limit, 10) || 20, 50);

        const where = { customerId };
        if (status) where.status = status;

        const rows = await prisma.reservation.findMany({
            where,
            take: take + 1,
            orderBy: { startDatetime: 'desc' },
            include: {
                businessProfile: {
                    select: { bizId: true, businessName: true, isTesting: true, logoUrl: true, category: true, businessMeta: true },
                },
                // A stay paid in the app: where its money is (held until
                // check-in, paid to the hotel, refunded) and what was paid.
                escrow: { select: { status: true, amountUsdc: true, feeUsdc: true, currency: true, amountGhs: true, feeGhs: true } },
            },
            ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
        });
        const hasMore = rows.length > take;
        // A hotel stay names its room (the room booked, from HotelRoom), so
        // the guest's app can show "Room 204, floor 2" (2026-12-08).
        const page = hasMore ? rows.slice(0, take) : rows;
        const roomIds = [...new Set(page.map((r) => r.serviceItemId).filter(Boolean))];
        const rooms = roomIds.length && prisma.hotelRoom && typeof prisma.hotelRoom.findMany === 'function'
            ? await prisma.hotelRoom.findMany({
                where: { id: { in: roomIds } },
                select: { id: true, businessProfileId: true, roomNumber: true, roomType: true, floor: true },
            })
            : [];
        const roomById = new Map(rooms.map((room) => [room.id, room]));
        // Cedi amounts go out as exact 2dp strings ("900.00"), the form the
        // app reads; null stays null (never 0).
        const { ghs2 } = view;
        const withRooms = page.map((r) => {
            const room = r.serviceItemId ? roomById.get(r.serviceItemId) : null;
            return {
                ...forGuest(r),
                amountGhs: ghs2(r.amountGhs),
                depositGhs: ghs2(r.depositGhs),
                penaltyAmountGhs: ghs2(r.penaltyAmountGhs),
                escrow: r.escrow
                    ? { ...r.escrow, amountGhs: ghs2(r.escrow.amountGhs), feeGhs: ghs2(r.escrow.feeGhs) }
                    : r.escrow,
                room: room && room.businessProfileId === r.businessProfileId
                    ? { id: room.id, roomNumber: room.roomNumber, roomType: room.roomType, floor: room.floor }
                    : null,
            };
        });
        return res.status(200).json({
            success: true,
            reservations: withRooms,
            hasMore,
            nextCursor: hasMore ? rows[take - 1].id : null,
        });
    } catch (err) {
        return res.status(500).json({ success: false, message: err.message });
    }
};

// ── DELETE /api/reservations/:reservationId — customer cancels ───────────────
exports.cancelReservation = async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        const reservation = await reservationLifecycle.cancelReservation(prisma, {
            reservationId: req.params.reservationId,
            customerId: req.user.id,
        });
        return res.status(200).json({ success: true, reservation });
    } catch (err) {
        if (err.code === 'RESERVATION_NOT_FOUND') return res.status(404).json({ success: false, message: err.message });
        if (['RESERVATION_NOT_CANCELLABLE', 'RESERVATION_STATE_CONFLICT', 'ESCROW_IN_DISPUTE', 'ESCROW_ECONOMIC_CONFLICT', 'ESCROW_ALREADY_FINALIZED'].includes(err.code)) {
            return res.status(409).json({ success: false, message: err.message });
        }
        logger.error({ err }, '[reservation.cancel] atomic lifecycle failure');
        return res.status(500).json({ success: false, message: err.message });
    }
};

// ── Who acts for the business ───────────────────────────────────────────────
// The owner, or staff whose permissions cover the job (services/businessActor).
// Front-desk work (confirm, decline, check in, check out, no-show) needs
// reservations.manage or hotel.front_desk.manage; the list needs any
// reservations or front-desk right. The lifecycle is called with the
// business's owner id (what it compares), so staff act for the business.
const RESERVATION_WORK = ['reservations.manage', 'hotel.front_desk.manage'];
// hotel.guests.view: concierge and guest-relations staff read who is booked and staying.
const RESERVATION_READ = ['reservations.view', 'reservations.manage', 'hotel.front_desk.manage', 'hotel.guests.view'];
const _reservationActor = async (prisma, req, anyOf) => {
    const { resolveBusinessActor } = require('../services/businessActor');
    return resolveBusinessActor(prisma, req, { anyOf });
};
const _notPermitted = (res) => res.status(403).json({ success: false, code: 'NOT_PERMITTED', message: 'You do not have permission to manage reservations for this business.' });

// ── GET /api/reservations/business/:bizId — the business sees all incoming ──
exports.listBusinessReservations = async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        const { status, limit, cursor } = req.query;
        const take = Math.min(parseInt(limit, 10) || 20, 50);

        const actor = await _reservationActor(prisma, req, RESERVATION_READ);
        if (!actor) return _notPermitted(res);
        const profile = { id: actor.businessProfileId };

        const where = { businessProfileId: profile.id };
        if (status) where.status = status;

        const rows = await prisma.reservation.findMany({
            where,
            take: take + 1,
            orderBy: { startDatetime: 'asc' },
            include: {
                businessProfile: { select: { category: true } },
                customer: { select: { id: true, username: true, displayName: true, profilePictureUrl: true, phoneNumber: true } },
            },
            ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
        });
        const hasMore = rows.length > take;
        return res.status(200).json({
            success: true,
            reservations: (hasMore ? rows.slice(0, take) : rows).map(({ businessProfile, ...r }) => ({
                ...view.withGuest(r), otherDates: view.otherDatesOf(r), ...view.kindOf(r, view.isHotel(businessProfile)),
            })),
            hasMore,
            nextCursor: hasMore ? rows[take - 1].id : null,
        });
    } catch (err) {
        return res.status(500).json({ success: false, message: err.message });
    }
};

// ── PATCH /api/reservations/:reservationId/confirm — business confirms ───────
exports.confirmReservation = async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        const actor = await _reservationActor(prisma, req, RESERVATION_WORK);
        if (!actor) return _notPermitted(res);
        const profile = { id: actor.businessProfileId };

        const { reservationId } = req.params;
        const updated = await reservationLifecycle.confirmReservation(prisma, {
            reservationId,
            businessProfileId: profile.id,
            businessNotes: req.body?.businessNotes || null,
        });

        // Fire-and-forget webhook for reservation confirmation
        emitWebhookEvent(profile.id, 'reservation.confirmed', {
            reservationId: updated.id,
            reservationRef: updated.reservationRef,
            customerId: updated.customerId,
            status: 'CONFIRMED',
            confirmedAt: updated.confirmedAt,
        });
        await notices.confirmed(req.app, updated.id);

        return res.status(200).json({ success: true, reservation: updated });
    } catch (err) {
        if (err.code === 'RESERVATION_NOT_FOUND') return res.status(404).json({ success: false, message: err.message });
        if (err.code === 'RESERVATION_CONFIRM_CONFLICT') return res.status(409).json({ success: false, message: err.message });
        logger.error({ err }, '[reservation.confirm] atomic lifecycle failure');
        return res.status(500).json({ success: false, message: err.message });
    }
};

/** Did the guest send the business a proof of payment that nobody answered yet? */
const _proofWaits = async (prisma, reservationId) => {
    if (!prisma.outsidePayment) return false;
    const direct = await prisma.outsidePayment.findUnique({ where: { kind_billId: { kind: 'STAY', billId: reservationId } }, select: { status: true } });
    return direct?.status === 'WAITING';
};

// ── PATCH /api/reservations/:reservationId/decline ───────────────────────────
// The hotel declines a request or cancels a stay it cannot honour. A stay
// paid in the app is refunded in the same transaction, the Azaman fee
// included (feeRefundPolicy: the business cancelled).
exports.declineReservation = async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        const actor = await _reservationActor(prisma, req, RESERVATION_WORK);
        if (!actor) return _notPermitted(res);
        const profile = { id: actor.businessProfileId };
        const reason = req.body && typeof req.body.reason === 'string' ? req.body.reason : null;
        let owed = null;
        // A request turned down is not a stay cancelled: say which.
        const { status: was, escrowId: held } = await prisma.reservation.findFirst({ where: { id: req.params.reservationId, businessProfileId: profile.id }, select: { status: true, escrowId: true } }) || {};
        const reservation = await reservationLifecycle.businessCancelReservation(prisma, {
            reservationId: req.params.reservationId,
            businessProfileId: profile.id,
            reason,
            actorUserId: req.user.id,
            onOwed: (told) => { owed = told; },
        });
        if (owed) await require('../services/outsidePayments').announce(req.app, owed).catch((err) => logger.warn({ err }, '[reservation.decline] refund notice failed'));
        if (['CANCELLED_CUSTOMER', 'CANCELLED_BUSINESS'].includes(was)) {
            return res.status(200).json({ success: true, reservation }); // answered before: the guest heard then
        }
        if (was === 'PENDING' && !held && !owed && !(await _proofWaits(prisma, reservation.id))) {
            await notices.declined(req.app, reservation.id, { reason });
            return res.status(200).json({ success: true, reservation });
        }
        try {
            const notifier = req.app.get('notificationService');
            if (reservation.customerId != null && notifier && typeof notifier.sendNotification === 'function') {
                const escrow = reservation.escrowId
                    ? await prisma.smartEscrow.findUnique({ where: { id: reservation.escrowId }, select: { status: true, amountUsdc: true, feeUsdc: true, refundTxHash: true, currency: true, amountGhs: true, feeGhs: true } })
                    : null;
                // What came back, as the refund recorded it.
                const refundRow = escrow && escrow.status === 'REFUNDED' && escrow.refundTxHash
                    ? await prisma.transactionHistory.findUnique({ where: { txHash: escrow.refundTxHash }, select: { amountUsdc: true, metadata: true } })
                    : null;
                const meta = refundRow && refundRow.metadata && typeof refundRow.metadata === 'object' ? refundRow.metadata : {};
                // 2 to 6 decimals: a sub-cent fee is shown, not rounded away.
                const usdc = (n) => {
                    const t = Number(n).toFixed(6).replace(/0+$/, '');
                    const [w, f = ''] = t.split('.');
                    return `${w}.${f.padEnd(2, '0')} USDC`;
                };
                const [business, direct] = await Promise.all([
                    prisma.businessProfile.findUnique({ where: { id: profile.id }, select: { businessName: true } }),
                    prisma.outsidePayment?.findUnique({ where: { kind_billId: { kind: 'STAY', billId: reservation.id } }, select: { status: true } }),
                ]);
                // Money paid to the hotel directly never was in Azaman.
                let refunded = 'Nothing was charged.';
                if (owed) refunded = `They have to give back the GH₵ ${owed.amount} you paid them directly.`;
                else if (direct?.status === 'WAITING') refunded = 'They still have to answer the proof of payment you sent.';
                const ghs = (n) => `GH₵ ${Number(n).toFixed(2)}`;
                if (escrow && escrow.status === 'REFUNDED' && escrow.currency === 'GHS') {
                    // A cedi stay: the refund recorded what came back in cedis.
                    if (Number(meta.feeRefundOwedGhs) > 0) {
                        refunded = `The price you paid (${ghs(escrow.amountGhs)}) is back in your cedi wallet. `
                            + `Our team will refund the Azaman fee (${ghs(meta.feeRefundOwedGhs)}) to you separately.`;
                    } else if (Number(meta.feeRefundedGhs) > 0) {
                        refunded = `Everything you paid (${ghs(Number(escrow.amountGhs) + Number(meta.feeRefundedGhs))}, the Azaman fee included) is back in your cedi wallet.`;
                    } else {
                        refunded = `The price you paid (${ghs(escrow.amountGhs)}) is back in your cedi wallet.`;
                    }
                } else if (escrow && escrow.status === 'REFUNDED') {
                    if (Number(meta.feeRefundOwedUsdc) > 0) {
                        refunded = `The price you paid (${usdc(escrow.amountUsdc)}) is back in your wallet. `
                            + `Our team will refund the Azaman fee (${usdc(meta.feeRefundOwedUsdc)}) to you separately.`;
                    } else if (Number(meta.feeRefundedUsdc) > 0) {
                        refunded = `Everything you paid (${usdc(refundRow.amountUsdc)}, the Azaman fee included) is back in your wallet.`;
                    } else if (Number(escrow.feeUsdc) > 0) {
                        refunded = `The price you paid (${usdc(escrow.amountUsdc)}) is back in your wallet; the Azaman fee (${usdc(escrow.feeUsdc)}) is kept.`;
                    } else {
                        refunded = `The ${usdc(escrow.amountUsdc)} you paid is back in your wallet.`;
                    }
                }
                await notifier.sendNotification({
                    userId: reservation.customerId,
                    title: 'Your stay was cancelled',
                    body: `${business?.businessName || 'The hotel'} cancelled ${reservation.reservationRef}. ${refunded}`
                        + (reason ? ` Reason: ${String(reason).slice(0, 140)}` : ''),
                    category: 'MONEY',
                    actionPayload: { route: '/bookings?tab=reservations' },
                });
            }
        } catch (_) { /* the cancellation stands either way */ }
        return res.status(200).json({ success: true, reservation });
    } catch (err) {
        if (err.code === 'RESERVATION_NOT_FOUND') return res.status(404).json({ success: false, message: err.message });
        if (['RESERVATION_NOT_CANCELLABLE', 'RESERVATION_STATE_CONFLICT', 'ESCROW_IN_DISPUTE', 'ESCROW_ECONOMIC_CONFLICT', 'ESCROW_ALREADY_FINALIZED'].includes(err.code)) {
            return res.status(409).json({ success: false, code: err.code, message: err.message });
        }
        logger.error({ err }, '[reservation.decline] atomic lifecycle failure');
        return res.status(500).json({ success: false, message: 'The cancellation failed and nothing changed. Try again.' });
    }
};

// ── Check-in by ID check (stayCheckInService) ───────────────────────────────
const _stayFail = (res, err, tag) => {
    if (err && err.httpStatus) return res.status(err.httpStatus).json({ success: false, code: err.code, message: err.message });
    logger.error({ err: err && err.message }, tag);
    return res.status(500).json({ success: false, message: 'Something went wrong. Try again.' });
};
const FRONT_DESK = ['reservations.manage', 'hotel.front_desk.manage'];

// POST /api/reservations/:reservationId/checkin-by-id  { azamanId }
// The owner, or staff with reservations.manage or hotel.front_desk.manage.
exports.checkInById = async (req, res) => {
    const prisma = req.app.get('prisma');
    let result;
    try {
        const { resolveBusinessActor } = require('../services/businessActor');
        const actor = await resolveBusinessActor(prisma, req, { anyOf: FRONT_DESK });
        if (!actor) return res.status(403).json({ success: false, code: 'NOT_PERMITTED', message: 'You cannot check guests in for this business.' });
        const { checkInByIdCheck } = require('../services/stayCheckInService');
        result = await checkInByIdCheck(prisma, {
            reservationId: req.params.reservationId,
            businessProfileId: actor.businessProfileId,
            actorUserId: actor.actorUserId,
            azamanId: req.body && req.body.azamanId,
        });
    } catch (err) {
        return _stayFail(res, err, '[reservation.checkInById] error');
    }
    // The guest hears at once (best effort): a check-in that was not them is
    // reported before the money is released.
    try {
        const notifier = req.app.get('notificationService');
        if (notifier && typeof notifier.sendNotification === 'function') {
            await notifier.sendNotification({
                userId: result.customerId,
                title: 'You were checked in by ID check',
                body: (result.businessName || 'Your hotel') + ' checked your ID and checked you in. '
                    + (result.paymentHeld ? 'Was this you? Confirm it or report it in Orders & bookings.' : 'Enjoy your stay.'),
                category: 'STOREFRONT',
                actionPayload: { route: '/bookings?tab=reservations', reservationId: result.reservation.id },
            });
        }
    } catch (err) {
        logger.error({ err: err && err.message, reservationId: result.reservation.id }, '[reservation.checkInById] guest notice failed');
    }
    return res.status(200).json({
        success: true,
        reservation: withDayHours(result.reservation),
        paymentHeld: result.paymentHeld,
        holdUntil: result.holdUntil,
    });
};

// POST /api/reservations/:reservationId/checkin/confirm — the guest: "That was me".
exports.confirmIdCheckIn = async (req, res) => {
    try {
        const { confirmStayCheckIn } = require('../services/stayCheckInService');
        const out = await confirmStayCheckIn(req.app.get('prisma'), { reservationId: req.params.reservationId, customerId: req.user.id });
        return res.status(200).json(out);
    } catch (err) {
        return _stayFail(res, err, '[reservation.confirmIdCheckIn] error');
    }
};

// POST /api/reservations/:reservationId/checkin/report  { reason } — the guest: "Not me".
exports.reportIdCheckIn = async (req, res) => {
    try {
        const { reportStayCheckIn } = require('../services/stayCheckInService');
        const out = await reportStayCheckIn(req.app.get('prisma'), {
            reservationId: req.params.reservationId, customerId: req.user.id, reason: req.body && req.body.reason,
        });
        return res.status(200).json(out);
    } catch (err) {
        return _stayFail(res, err, '[reservation.reportIdCheckIn] error');
    }
};

// GET /api/reservations/policy/penalties — the hotel's cancellation and
// no-show terms for paid stays, and Azaman's limits (anyone acting for the
// business reads them). PUT changes them (owner or settings.manage).
exports.getStayPenaltyTerms = async (req, res) => {
    try {
        const prisma = req.app.get('prisma');
        const { resolveBusinessActor } = require('../services/businessActor');
        const actor = await resolveBusinessActor(prisma, req);
        if (!actor) return res.status(404).json({ success: false, message: 'Business profile not found.' });
        const profile = await prisma.businessProfile.findUnique({ where: { id: actor.businessProfileId } });
        const terms = require('../services/stayPenaltyTerms');
        return res.status(200).json({
            success: true,
            terms: terms.hotelTerms(profile),
            limits: await terms.readLimits(prisma),
            maxLateCancelHours: terms.MAX_LATE_CANCEL_HOURS,
        });
    } catch (err) {
        return _stayFail(res, err, '[reservation.getStayPenaltyTerms] error');
    }
};
exports.setStayPenaltyTerms = async (req, res) => {
    try {
        const prisma = req.app.get('prisma');
        const { resolveBusinessActor } = require('../services/businessActor');
        const actor = await resolveBusinessActor(prisma, req, { anyOf: ['settings.manage'] });
        if (!actor) return res.status(403).json({ success: false, code: 'NOT_PERMITTED', message: 'Only the owner or a manager with settings rights can change this.' });
        const { setHotelTerms } = require('../services/stayPenaltyTerms');
        const body = req.body || {};
        const out = await setHotelTerms(prisma, {
            businessProfileId: actor.businessProfileId,
            lateCancelHours: body.lateCancelHours,
            lateCancelBps: body.lateCancelBps,
            noShowBps: body.noShowBps,
        });
        return res.status(200).json({ success: true, ...out });
    } catch (err) {
        return _stayFail(res, err, '[reservation.setStayPenaltyTerms] error');
    }
};

// GET/PUT /api/reservations/policy/checkin — may staff check guests in by ID?
// Read: anyone acting for the business. Change: the owner or settings.manage.
exports.getCheckInPolicy = async (req, res) => {
    try {
        const prisma = req.app.get('prisma');
        const { resolveBusinessActor } = require('../services/businessActor');
        const actor = await resolveBusinessActor(prisma, req);
        if (!actor) return res.status(404).json({ success: false, message: 'Business profile not found.' });
        const profile = await prisma.businessProfile.findUnique({ where: { id: actor.businessProfileId } });
        const { stayCheckInPolicy } = require('../services/stayCheckInService');
        return res.status(200).json({ success: true, policy: stayCheckInPolicy(profile) });
    } catch (err) {
        return _stayFail(res, err, '[reservation.getCheckInPolicy] error');
    }
};
exports.setCheckInPolicy = async (req, res) => {
    try {
        const prisma = req.app.get('prisma');
        const { resolveBusinessActor } = require('../services/businessActor');
        const actor = await resolveBusinessActor(prisma, req, { anyOf: ['settings.manage'] });
        if (!actor) return res.status(403).json({ success: false, code: 'NOT_PERMITTED', message: 'Only the owner or a manager with settings rights can change this.' });
        const { setStayCheckInPolicy } = require('../services/stayCheckInService');
        const policy = await setStayCheckInPolicy(prisma, { businessProfileId: actor.businessProfileId, allowIdCheck: req.body && req.body.allowIdCheck });
        return res.status(200).json({ success: true, policy });
    } catch (err) {
        return _stayFail(res, err, '[reservation.setCheckInPolicy] error');
    }
};

// ── PATCH /api/reservations/:reservationId/checkin ───────────────────────────
// A stay paid in the app checks in only by the guest's QR (that is what
// releases the money to the hotel); staff cannot check it in by hand.
exports.checkInReservation = async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        const actor = await _reservationActor(prisma, req, RESERVATION_WORK);
        if (!actor) return _notPermitted(res);
        const { isPaidReservation, qrCheckInRequiredError } = require('../services/stayPaymentService');
        if (await isPaidReservation(prisma, req.params.reservationId)) {
            const e = qrCheckInRequiredError();
            return res.status(e.httpStatus).json({ success: false, code: e.code, message: e.message });
        }
        const reservation = await reservationLifecycle.checkInReservation(prisma, {
            reservationId: req.params.reservationId,
            businessProfileId: actor.businessProfileId,
        });
        return res.status(200).json({ success: true, reservation: withDayHours(reservation) });
    } catch (err) {
        if (err.code === 'RESERVATION_NOT_FOUND') return res.status(404).json({ success: false, message: err.message });
        if (['RESERVATION_NOT_CHECKIN_READY', 'RESERVATION_STATE_CONFLICT', 'ESCROW_IN_DISPUTE', 'ESCROW_ECONOMIC_CONFLICT', 'ESCROW_ALREADY_FINALIZED', 'QR_CHECKIN_REQUIRED'].includes(err.code)) {
            return res.status(409).json({ success: false, code: err.code, message: err.message });
        }
        logger.error({ err }, '[reservation.checkin] atomic lifecycle failure');
        return res.status(500).json({ success: false, message: err.message });
    }
};

// ── PATCH /api/reservations/:reservationId/checkout ──────────────────────────

// ── PATCH /api/reservations/:reservationId/no-show ─────────────────────────
exports.markNoShowReservation = async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        const actor = await _reservationActor(prisma, req, RESERVATION_WORK);
        if (!actor) return _notPermitted(res);
        const reservation = await reservationLifecycle.markNoShowReservation(prisma, {
            reservationId: req.params.reservationId,
            businessProfileId: actor.businessProfileId,
        });
        return res.status(200).json({ success: true, reservation });
    } catch (err) {
        if (err.code === 'RESERVATION_NOT_FOUND') return res.status(404).json({ success: false, message: err.message });
        if (['RESERVATION_NOT_NO_SHOW_READY', 'RESERVATION_STATE_CONFLICT', 'BOOKING_NO_LONGER_CONFIRMED', 'ESCROW_IN_DISPUTE', 'ESCROW_ECONOMIC_CONFLICT', 'ESCROW_ALREADY_FINALIZED'].includes(err.code)) {
            return res.status(409).json({ success: false, message: err.message });
        }
        logger.error({ err }, '[reservation.no-show] atomic lifecycle failure');
        return res.status(500).json({ success: false, message: err.message });
    }
};

exports.checkOutReservation = async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        const actor = await _reservationActor(prisma, req, RESERVATION_WORK);
        if (!actor) return _notPermitted(res);
        const updated = await reservationLifecycle.checkOutReservation(prisma, {
            reservationId: req.params.reservationId,
            businessProfileId: actor.businessProfileId,
        });
        return res.status(200).json({ success: true, reservation: withDayHours(updated) });
    } catch (err) {
        if (err.code === 'RESERVATION_NOT_FOUND') return res.status(404).json({ success: false, message: err.message });
        if (['RESERVATION_NOT_CHECKOUT_READY', 'RESERVATION_STATE_CONFLICT'].includes(err.code)) {
            return res.status(409).json({ success: false, message: err.message });
        }
        // The room bill is not settled yet (services/stayFolioService).
        if (err.code === 'ROOM_BILL_OPEN') {
            return res.status(409).json({ success: false, code: err.code, message: err.message, tabId: err.tabId, billStatus: err.billStatus });
        }
        logger.error({ err }, '[reservation.checkout] atomic lifecycle failure');
        return res.status(500).json({ success: false, message: err.message });
    }
};

// ── GET /api/reservations/:reservationId — single reservation detail ─────────
exports.getReservation = async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        const userId  = req.user.id;
        const { reservationId } = req.params;
        const r = await prisma.reservation.findUnique({
            where:   { id: reservationId },
            include: {
                businessProfile: { select: { bizId: true, businessName: true, isTesting: true, logoUrl: true, category: true, businessMeta: true } },
                customer:        { select: { id: true, username: true, displayName: true } },
            },
        });
        if (!r) return res.status(404).json({ success: false, message: 'Reservation not found.' });
        // The business's side: the owner, or staff with a reservations right.
        const profile = r.customerId === userId ? null
            : await require('../services/businessActor').actorProfile(prisma, req, RESERVATION_READ, { id: true });
        const isOwner = profile?.id === r.businessProfileId;
        if (r.customerId !== userId && !isOwner)
            return res.status(403).json({ success: false, message: 'Forbidden.' });
        return res.status(200).json({ success: true, reservation: isOwner ? view.withGuest(forGuest(r)) : forGuest(r) });
    } catch (err) {
        return res.status(500).json({ success: false, message: err.message });
    }
};

// ── GET /api/reservations/availability?bizId=&date= ─────────────────────────
exports.getAvailability = async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        const { bizId, date, locationId } = req.query;
        if (!bizId || !date) return res.status(400).json({ success: false, message: 'bizId and date are required.' });

        const d = new Date(date);
        if (isNaN(d.getTime())) return res.status(400).json({ success: false, message: 'Invalid date.' });

        const biz = await _getBiz(prisma, bizId);

        const rules = await prisma.availabilityRule.findMany({
            where: {
                businessProfileId: biz.id,
                isActive: true,
                ...(locationId ? { locationId } : {}),
            },
        });

        const dayStart = new Date(date); dayStart.setHours(0, 0, 0, 0);
        const dayEnd   = new Date(date); dayEnd.setHours(23, 59, 59, 999);
        const existing = await prisma.reservation.findMany({
            where: {
                businessProfileId: biz.id,
                status: { in: ['PENDING', 'CONFIRMED', 'CHECKED_IN'] },
                startDatetime: { gte: dayStart, lte: dayEnd },
            },
            select: { startDatetime: true, endDatetime: true, serviceItemId: true },
        });

        return res.status(200).json({ success: true, rules, existingBookings: existing });
    } catch (err) {
        const code = err.status || 500;
        return res.status(code).json({ success: false, message: err.message });
    }
};

// ── post-commit notification delivery (best-effort contract) ──────────────
// The reservation state change is the COMMITTED TRUTH of these flows. The
// notification is a side effect delivered AFTER that commit; making its
// transient failure fatal would return a misleading 500 for a request that
// actually succeeded (the exact failure class this PR removes). Contract:
// notification persistence is best-effort — on failure it is retried once,
// then logged for operator follow-up ( WARN), and the response reflects the
// already-committed reservation. This is deliberately NOT an outbox; a
// durable/transactional outbox for reservation events would be its own
// separately scoped change. Real-time emits are likewise non-fatal.
const notifyBestEffort = async (prisma, payload, flowTag) => {
    for (let attempt = 1; attempt <= 2; attempt++) {
        try {
            await prisma.notification.create({ data: payload });
            return;
        } catch (err) {
            if (attempt === 2) {
                logger.warn({ err: err && err.message, flowTag }, 'Reservation notification delivery failed after retry; reservation change already committed');
                return;
            }
        }
    }
};

// ── Other dates (services/reservationOffers) ─────────────────────────────
// POST /api/reservations/:reservationId/counter-propose  the business offers
// POST /api/reservations/:reservationId/accept-counter   the guest: yes
// POST /api/reservations/:reservationId/decline-counter  the guest: no
const _db = (req) => req.prisma || req.app.get('prisma');
const _setting = (req, key) => (req.app && typeof req.app.get === 'function' ? req.app.get(key) : null);
const _offerFail = (res, err, tag) => {
    if (err && err.httpStatus && err.httpStatus < 500) return res.status(err.httpStatus).json({ success: false, code: err.code, message: err.message });
    logger.error({ err }, tag);
    return res.status(500).json({ success: false, message: 'Something went wrong. Try again.' });
};

/** The guest hears that other dates were offered: a push when their app is closed, a notice either way. */
const tellOtherDates = async (req, prisma, reservation) => {
    const business = await prisma.businessProfile.findUnique({
        where: { id: reservation.businessProfileId }, select: { businessName: true, category: true },
    });
    const hotel = view.isHotel(business);
    const dates = view.otherDatesOf(reservation);
    const when = view.whenWords({ start: dates.startDatetime, end: dates.endDatetime, hotel, dayStay: reservation.dayStay });
    const payload = {
        action: 'COUNTER_PROPOSAL',
        type: 'COUNTER_PROPOSAL',
        ...(hotel ? { route: `/stays/${reservation.id}` } : {}),
        reservationId: reservation.id,
        proposedStartDatetime: dates.startDatetime,
        proposedEndDatetime: dates.endDatetime,
    };
    const notice = {
        userId: reservation.customerId,
        category: 'STOREFRONT',
        title: hotel ? `${business.businessName} offers other dates` : `${business.businessName} proposed an alternative time`,
        body: `${when}${dates.priceGhs ? `, GH₵ ${dates.priceGhs}` : ''}. Say yes or no.${dates.message ? ` "${dates.message.slice(0, 160)}"` : ''}`,
        actionPayload: payload,
    };
    const notifier = _setting(req, 'notificationService');
    if (notifier && typeof notifier.sendNotification === 'function') {
        try { await notifier.sendNotification(notice); } catch (err) { logger.warn({ err: err && err.message }, 'COUNTER_PROPOSAL notice failed'); }
    } else {
        await notifyBestEffort(prisma, notice, 'COUNTER_PROPOSAL');
    }
    // Real-time push (non-fatal: a socket transport error must not turn a
    // committed counter-proposal into a 500 either)
    const io = _setting(req, 'socketio') || _setting(req, 'io');
    if (io) {
        try {
            io.to(`user_${reservation.customerId}`).emit('counter_proposal', {
                reservationId: reservation.id,
                businessName: business.businessName,
                proposedStartDatetime: dates.startDatetime,
                proposedEndDatetime: dates.endDatetime,
                message: dates.message,
            });
        } catch (sockErr) {
            logger.warn({ err: sockErr && sockErr.message }, 'counter_proposal socket emit non-fatal');
        }
    }
};
exports.tellOtherDates = tellOtherDates;

exports.counterProposeReservation = async (req, res) => {
    try {
        const prisma = _db(req);
        const { proposedStartDatetime, proposedEndDatetime, message } = req.body || {};
        if (!proposedStartDatetime) {
            return res.status(400).json({ success: false, message: 'proposedStartDatetime is required.' });
        }
        // The owner, or staff with reservations.manage / hotel.front_desk.manage.
        const actor = await _reservationActor(prisma, req, RESERVATION_WORK);
        if (!actor) return _notPermitted(res);
        const reservation = await offers.offer(prisma, {
            reservationId: req.params.reservationId,
            businessProfileId: actor.businessProfileId,
            start: proposedStartDatetime,
            end: proposedEndDatetime,
            message,
            actorId: req.user.id,
        });
        await tellOtherDates(req, prisma, reservation);
        return res.json({ success: true, reservation, otherDates: view.otherDatesOf(reservation) });
    } catch (err) {
        return _offerFail(res, err, '[counterProposeReservation]');
    }
};

exports.acceptCounterProposal = async (req, res) => {
    try {
        const prisma = _db(req);
        const { reservation, wasPending } = await offers.accept(prisma, { reservationId: req.params.reservationId, customerId: req.user.id });
        if (_setting(req, 'notificationService')) {
            await notices.otherDatesAnswered(req.app, reservation.id, { accepted: true });
        } else {
            const owner = await prisma.businessProfile.findUnique({ where: { id: reservation.businessProfileId }, select: { userId: true } });
            if (owner) {
                await notifyBestEffort(prisma, {
                    userId: owner.userId,
                    category: 'STOREFRONT',
                    title: 'Counter-proposal accepted',
                    body: 'The customer accepted your proposed alternative time.',
                    actionPayload: { action: 'COUNTER_PROPOSAL_ACCEPTED', type: 'COUNTER_PROPOSAL_ACCEPTED', reservationId: reservation.id },
                }, 'COUNTER_PROPOSAL_ACCEPTED');
            }
        }
        if (wasPending) {
            emitWebhookEvent(reservation.businessProfileId, 'reservation.confirmed', {
                reservationId: reservation.id, reservationRef: reservation.reservationRef, customerId: reservation.customerId,
                status: 'CONFIRMED', confirmedAt: reservation.confirmedAt,
            });
        }
        return res.json({ success: true, reservation });
    } catch (err) {
        return _offerFail(res, err, '[acceptCounterProposal]');
    }
};

exports.declineCounterProposal = async (req, res) => {
    try {
        const prisma = _db(req);
        const { reservation, offered } = await offers.decline(prisma, { reservationId: req.params.reservationId, customerId: req.user.id });
        await notices.otherDatesAnswered(req.app, reservation.id, { accepted: false, offered });
        return res.json({ success: true, reservation });
    } catch (err) {
        return _offerFail(res, err, '[declineCounterProposal]');
    }
};
