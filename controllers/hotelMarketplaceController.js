'use strict';

/**
 * Customer-facing hotel marketplace adapter.
 *
 * Hotel inventory lives in HotelRoom/HotelRateOverride/HotelRoomBlock, not in
 * BusinessProduct. This controller exposes that domain without creating a
 * second reservation engine: reservation creation is delegated to the
 * canonical reservationController after authoritative room/rate validation.
 */

const logger = require('../src/config/logger');
const { Prisma } = require('@prisma/client');
const reservationController = require('./reservationController');
// One pricing for the quote, the reservation and the paid stay.
const { startOfUtcDay, findNightlyRates, loadPricing, priceNights, nightlyGhsTotal, chargedWeekendNightsOf } = require('../services/hotelPricingService');
// Rooms for the day: whether this hotel sells them, its hours and its prices.
const { GUEST_LAST_CALL_MS, DAY_STAY_SETTINGS, dayStayOf, readDayStay, dayPriceOf, asksForDay } = require('../services/hotelDayStay');
const { bookingEscrowFee } = require('../services/bookingEscrowService');
const priceService = require('../services/businessPriceService');
const { publicProductView } = require('../services/productMedia');
const { shelfVisibleWhere, publicStockFields, restockFor } = require('../services/productStockDisplay');
// A room is sold for its dates, not for today's housekeeping status.
const roomAvailability = require('../services/hotelRoomAvailability');
const { isTesting } = require('../services/testingBusiness');
const { withPublicFeatured } = require('../services/marketplace/featuredBusiness');
const { withPublicDineInSwitches } = require('../services/marketplace/dineInSwitches');
const { toPublicBusinessMeta } = require('../services/marketplace/publicBusinessProfile');

const usdcOrNull = (value) => {
    if (value == null) return null;
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? n : null;
};
const ghsOrNull = (value) => {
    if (value == null) return null;
    const d = new Prisma.Decimal(String(value));
    return d.gt(0) ? d.toFixed(2) : null;
};

const MAX_QUOTE_NIGHTS = 60;

/** A refusal of ours (services/hotelDayStay): its code and words. Anything else is thrown on. */
const refuse = (res, err) => {
    if (!err?.statusCode || !err.code) throw err;
    return res.status(err.statusCode).json({ success: false, code: err.code, message: err.message });
};

/**
 * `reason`: why it cannot be booked (hotelRoomAvailability.whyNotBookable), or
 * null. Only what this hotel sells is sent: no weekend price when it switched
 * that off, no day price when it does not sell rooms by the day.
 */
function toPublicRoom(business, room, reason, { dayStay = false } = {}) {
    const weekend = business.weekendPriceOn !== false;
    const dayPrice = dayStayOf(business) && dayPriceOf(room);
    return {
        id: room.id,
        businessProfileId: room.businessProfileId,
        locationId: room.locationId,
        roomNumber: room.roomNumber,
        roomType: room.roomType,
        floor: room.floor,
        capacity: room.capacity,
        bedConfig: room.bedConfig,
        status: room.status,
        // A rate that was never set is unknown (null), never 0 (2026-12-08).
        basePriceUsdc: usdcOrNull(room.basePriceUsdc),
        weekendPriceUsdc: weekend ? usdcOrNull(room.weekendPriceUsdc) : null,
        // The hotel's nightly cedi rates (HotelRoom.basePriceGhs /
        // weekendPriceGhs): exact 2dp strings, null when the hotel has not
        // set one. Never a conversion of the USDC rate.
        priceGhs: ghsOrNull(room.basePriceGhs),
        weekendPriceGhs: weekend ? ghsOrNull(room.weekendPriceGhs) : null,
        // The room for one day, between the hours of business.dayStay.
        dayPriceGhs: dayPrice ? dayPrice.toFixed(2) : null,
        amenities: room.amenities || [],
        imageUrls: room.imageUrls || [],
        // Whether this room can be booked: for the dates asked for, or at all
        // when none are. The app reads this, never `status`, which is only
        // what the room is doing today (hotelRoomAvailability, the one rule).
        bookable: reason === null,
        notBookableReason: reason,
        notBookableText: roomAvailability.reasonText(reason, { dayStay }),
    };
}

/** The stay of ?day, or ?checkIn&checkOut, on the business page, or null: it shows the rooms either way. */
function pageDates(business, query = {}) {
    if (query.day) {
        try {
            const { start, end } = readDayStay(business, query.day, { lastCallMs: GUEST_LAST_CALL_MS });
            return { checkInDay: start, checkOutDay: end, dayStay: true };
        } catch (err) {
            if (err.code) return null;
            throw err;
        }
    }
    const checkInDay = startOfUtcDay(query.checkIn);
    const checkOutDay = startOfUtcDay(query.checkOut);
    if (!checkInDay || !checkOutDay || checkOutDay <= checkInDay || checkInDay < startOfUtcDay(Date.now())) return null;
    return (checkOutDay - checkInDay) / 86400000 > MAX_QUOTE_NIGHTS ? null : { checkInDay, checkOutDay, dayStay: false };
}

/** Every room of the hotel's page with the one field that says it can be booked. */
async function publicRooms(prisma, business, rooms, query) {
    const dates = pageDates(business, query);
    const guests = parseInt(query?.guests, 10) || null;
    if (!dates) {
        const forDay = dayStayOf(business) !== null;
        const hasPrice = (room) => ghsOrNull(room.basePriceGhs) !== null || usdcOrNull(room.basePriceUsdc) !== null
            || (forDay && dayPriceOf(room) !== null);
        return rooms.map((room) => toPublicRoom(business, room, roomAvailability.whyNotBookable(room, { guests, priced: hasPrice(room) })));
    }
    const { checkInDay, checkOutDay, dayStay } = dates;
    const taken = await roomAvailability.takenOver(prisma, {
        businessProfileId: business.id, roomIds: rooms.map((r) => r.id), start: checkInDay, end: checkOutDay, dayStay,
    });
    const pricing = dayStay ? null : await loadPricing(prisma, business.id, checkInDay, checkOutDay);
    const hasPrice = (room) => {
        if (dayStay) return dayPriceOf(room) !== null;
        const nightly = priceNights(pricing, room, checkInDay, checkOutDay);
        return nightlyGhsTotal(nightly) !== null || nightly.some((n) => new Prisma.Decimal(n.priceUsdc).gt(0));
    };
    return rooms.map((room) => {
        const priced = hasPrice(room);
        return toPublicRoom(business, room, roomAvailability.whyNotBookable(room, {
            checkInDay, guests, blocked: taken.blocked.has(room.id), booked: taken.booked.has(room.id), priced, dayGuests: taken.dayGuests,
        }), { dayStay });
    });
}



// PUBLIC: a failure is logged and answered with a generic message. Without
// this it reached the global error handler, which adds err.message
// (database text) outside production.
exports.getBusinessDetail = async (req, res) => {
    try {
        return await businessDetail(req, res);
    } catch (err) {
        logger.error({ err }, '[getBusinessDetail] error');
        return res.status(500).json({ success: false, message: 'We could not load this business. Try again.' });
    }
};

async function businessDetail(req, res) {
    const prisma = req.app.get('prisma');
    const { bizId } = req.params;

    const business = await prisma.businessProfile.findUnique({
        where: { bizId },
        select: {
            id: true,
            bizId: true,
            businessName: true, isTesting: true,
            category: true,
            description: true,
            website: true,
            logoUrl: true,
            coverPhotoUrl: true,
            // The owner's brand kit and ad colours (validated hex on save;
            // null when never chosen). Already public on the profile allowlist
            // (services/marketplace/publicBusinessProfile).
            brandAccentColor: true,
            brandNeutralColor: true,
            adAccentColor: true,
            phoneNumber: true,
            contactEmail: true,
            address: true,
            country: true,
            isVerified: true,
            isSuspended: true,
            isPausedByOwner: true,
            totalEscrows: true,
            completedEscrows: true,
            averageRating: true,
            reviewCount: true,
            businessMeta: true,
            weekendNights: true,
            weekendPriceOn: true,
            ...DAY_STAY_SETTINGS,
            isFeatured: true,
            featuredUntil: true,
            selfServiceDineIn: true,
            acceptsReservations: true,
            locations: {
                where: { isActive: true },
                orderBy: [{ isPrimary: 'desc' }, { label: 'asc' }],
            },
            products: {
                where: { isActive: true, isAvailable: true, AND: [shelfVisibleWhere()] },
                orderBy: [{ catalogSectionId: 'asc' }, { name: 'asc' }],
            },
            hotelRooms: {
                where: { status: { not: 'MAINTENANCE' } },
                orderBy: [{ floor: 'asc' }, { roomNumber: 'asc' }],
            },
        },
    });

    if (!business || business.isSuspended) {
        return res.status(404).json({ success: false, message: 'Business not found.' });
    }
    // One of Azaman's own testing businesses never reads as verified.
    if (isTesting(business)) business.isVerified = false;

    const isHotel = business.category === 'HOSPITALITY';
    // Tracked stock at zero: listed as sold out unless the owner chose HIDE
    // (those were left out by the query). services/productStockDisplay.
    // stockState / stockLeft / restock ride beside soldOut.
    const restock = await restockFor(prisma, business.products, req.app.get('logger'));
    for (const p of business.products) Object.assign(p, publicStockFields(p, restock));
    // PUBLIC: no cost, supplier, sales, reorder level or media.studio
    // (services/productMedia publicProductView).
    const products = business.products.map(publicProductView).map((product) => ({
        ...product,
        // null for a product priced only in cedis, never 0.
        priceUsdc: product.priceUsdc === null || product.priceUsdc === undefined ? null : Number(product.priceUsdc),
        imageUrls: Array.isArray(product.imageUrls) ? product.imageUrls : [],
        variants: product.variants ?? null,
        modifierGroups: product.modifierGroups ?? null,
    }));

    // Authoritative GHS listing price on the customer-facing business-detail
    // response (review 2026-10-18): the SAME shared resolver as every other
    // product read surface (businessProductService._attachGhsPrices), so
    // /api/marketplace/business/:bizId carries the identical priceGhs
    // contract — exact 2dp string when an eligible current BusinessPrice
    // row exists, null otherwise (never a converted/relabeled priceUsdc).
    // Per-identity fail-closed semantics come from the resolver itself.
    if (products.length > 0) {
        const resolvedGhs = await priceService.resolveEffectiveGhsPrices(
            prisma,
            products.map((product) => product.id),
        );
        for (const product of products) {
            const row = resolvedGhs.get(product.id);
            product.priceGhs = row
                ? priceService.pesewasToGhsString(priceService.toPesewas(row.amountExact))
                : null;
        }
    }

    // The switches themselves are the hotel's business; what they mean is sent.
    // The rooms go out as a customer may read them, never as they are stored.
    const { weekendPriceOn, dayStayOn, dayStayFrom, dayStayUntil, hotelRooms: storedRooms, ...shown } = business;
    const hotelRooms = isHotel ? await publicRooms(prisma, business, storedRooms, req.query) : [];
    return res.json({
        success: true,
        data: {
            business: {
                // `featured` from the one read rule; the stored columns are
                // not published (services/marketplace/featuredBusiness).
                ...withPublicDineInSwitches(withPublicFeatured(shown)),
                businessMeta: toPublicBusinessMeta(business.businessMeta, business.category),
                // The nights a hotel's weekend price is for (0 Sunday to 6
                // Saturday); none when it has no weekend price.
                weekendNights: isHotel ? chargedWeekendNightsOf(business) : undefined,
                // From when until when it lets rooms for the day, or null.
                dayStay: isHotel ? dayStayOf(business) : null,
                averageRating: Number(business.averageRating),
                products,
                locations: business.locations,
                hotelRooms,
            },
            products,
            hotelRooms,
        },
    });
}

// =============================================================================
// GET /api/marketplace/business/:bizId/stay-quote?checkIn&checkOut&guests
//                                               or ?day&guests (a day stay)
//
// Read-only. For the chosen dates and guests, every room's exact total (the
// same per-night pricing the reservation charges: overrides, weekend rate,
// base rate) and whether it can be booked, with the reason when not. The app
// showed nights x base rate, which differed from the server total whenever a
// weekend or an override fell inside the stay, and offered rooms that the
// reservation then refused (too small, blocked, already booked).
// Mirrors createHotelReservation's checks and reservationController's
// double-booking rule (active reservation on the same room overlapping).
// =============================================================================

exports.getStayQuote = async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        const { bizId } = req.params;
        const dayStay = req.query.day !== undefined;
        let checkInDay = startOfUtcDay(req.query.checkIn);
        let checkOutDay = startOfUtcDay(req.query.checkOut);
        if (!dayStay && (!checkInDay || !checkOutDay || checkOutDay <= checkInDay)) {
            return res.status(400).json({ success: false, code: 'DATES_INVALID', message: 'Check-out must be after check-in.' });
        }
        if (!dayStay && checkInDay < startOfUtcDay(Date.now())) {
            return res.status(400).json({ success: false, code: 'DATES_PAST', message: 'Check-in cannot be in the past.' });
        }
        const nightsCount = dayStay ? 0 : Math.round((checkOutDay - checkInDay) / 86400000);
        if (nightsCount > MAX_QUOTE_NIGHTS) {
            return res.status(400).json({ success: false, code: 'STAY_TOO_LONG', message: `A stay can be at most ${MAX_QUOTE_NIGHTS} nights.` });
        }
        const guests = Math.min(Math.max(parseInt(req.query.guests, 10) || 1, 1), 50);
        // Optional: quote only the rooms of one room type (the app opens
        // booking on a type the guest picked). Room types are the hotel's own
        // HotelRoom.roomType labels, matched exactly; a type this hotel has
        // no room of is a 400, never an empty list.
        let roomTypeFilter = null;
        if (req.query.roomType !== undefined) {
            roomTypeFilter = typeof req.query.roomType === 'string' ? req.query.roomType.trim() : '';
            if (!roomTypeFilter || roomTypeFilter.length > 50) {
                return res.status(400).json({ success: false, code: 'ROOM_TYPE_INVALID', message: 'roomType must be a room type name of up to 50 characters.' });
            }
        }

        const business = await prisma.businessProfile.findUnique({
            where: { bizId },
            select: { id: true, category: true, isSuspended: true, isPausedByOwner: true, businessMeta: true, ...DAY_STAY_SETTINGS },
        });
        if (!business || business.isSuspended) {
            return res.status(404).json({ success: false, message: 'Business not found.' });
        }
        if (business.category !== 'HOSPITALITY') {
            return res.status(409).json({ success: false, message: 'This business is not configured as a hotel.' });
        }
        // The hours of that day at this hotel: the stay from here on.
        const hours = dayStay ? readDayStay(business, req.query.day, { lastCallMs: GUEST_LAST_CALL_MS }) : null;
        if (hours) [checkInDay, checkOutDay] = [hours.start, hours.end];

        const allRooms = await prisma.hotelRoom.findMany({
            where: { businessProfileId: business.id, retiredAt: null },
            orderBy: [{ floor: 'asc' }, { roomNumber: 'asc' }],
        });
        const rooms = roomTypeFilter === null
            ? allRooms
            : allRooms.filter((r) => r.roomType === roomTypeFilter);
        if (roomTypeFilter !== null && rooms.length === 0) {
            return res.status(400).json({ success: false, code: 'ROOM_TYPE_UNKNOWN', message: 'This hotel has no rooms of that type.' });
        }
        const ids = rooms.map((r) => r.id);
        const taken = await roomAvailability.takenOver(prisma, { businessProfileId: business.id, roomIds: ids, start: checkInDay, end: checkOutDay, dayStay });
        const pricing = dayStay ? null : await loadPricing(prisma, business.id, checkInDay, checkOutDay);
        // The Azaman fee on a stay paid in the app, from the same function
        // the payment charges with.
        const settings = await prisma.globalSettings.findUnique({ where: { id: 1 } });
        const round6 = (n) => parseFloat(Number(n).toFixed(6));
        const { stayPayCurrency, stayFeeGhs } = require('../services/stayPaymentService');

        const quoted = [];
        for (const room of rooms) {
            const nightly = dayStay ? [] : priceNights(pricing, room, checkInDay, checkOutDay);
            const total = nightly.reduce((sum, n) => sum.add(n.priceUsdc), new Prisma.Decimal(0));
            // Cedis first: every night priced in cedis makes a cedi stay.
            const totalGhs = dayStay ? dayPriceOf(room) : nightlyGhsTotal(nightly);
            // A day stay is paid at the hotel, so there is no fee to show.
            const payCurrency = dayStay ? null : stayPayCurrency({ totalGhs, totalUsdc: total, settings });
            // Today's status (occupied, being cleaned) does not decide other
            // dates: only out of service, the dates' closures and bookings,
            // and a guest not yet checked out for tonight do.
            const reason = roomAvailability.whyNotBookable(room, {
                checkInDay, guests, blocked: taken.blocked.has(room.id), booked: taken.booked.has(room.id),
                priced: totalGhs != null || total.gt(0), dayGuests: taken.dayGuests,
            });
            const feeGhs = totalGhs && !dayStay ? stayFeeGhs(settings, totalGhs) : null;
            quoted.push({
                roomId: room.id,
                roomNumber: room.roomNumber,
                floor: room.floor,
                roomType: room.roomType,
                bookable: reason === null,
                reason,
                capacity: room.capacity,
                // Unknown is null, never 0.
                totalUsdc: total.gt(0) ? Number(total.toFixed(8)) : null,
                // The exact cedi total of the hotel's cedi rates; null when
                // any night has none (never a conversion of the USDC total).
                totalGhs: totalGhs ? totalGhs.toFixed(2) : null,
                // How a stay paid in the app is paid: GHS (the cedi wallet,
                // when every night has a cedi price), USDC (the older rate),
                // or null (it cannot be paid in the app; book and pay at
                // the hotel).
                payCurrency,
                feeGhs: feeGhs ? feeGhs.toFixed(2) : null,
                payTotalGhs: feeGhs ? totalGhs.add(feeGhs).toFixed(2) : null,
                // Paying in the app: the price plus the Azaman fee, held
                // until check-in. payTotalUsdc is what the guest approves.
                feeUsdc: total.gt(0) ? bookingEscrowFee(settings, round6(Number(total))).feeUsdc : null,
                payTotalUsdc: total.gt(0) ? round6(round6(Number(total)) + bookingEscrowFee(settings, round6(Number(total))).feeUsdc) : null,
                nightly: nightly.map((n) => ({
                    date: n.date,
                    priceUsdc: Number(n.priceUsdc) > 0 ? Number(n.priceUsdc) : null,
                    priceGhs: n.priceGhs,
                    source: n.source,
                })),
            });
        }

        return res.status(200).json({
            success: true,
            checkIn: checkInDay.toISOString().slice(0, 10),
            checkOut: checkOutDay.toISOString().slice(0, 10),
            nights: nightsCount,
            kind: dayStay ? 'DAY' : 'NIGHT',
            // The hours of a day stay; null for nights.
            from: hours ? hours.from : null,
            until: hours ? hours.until : null,
            guests,
            roomType: roomTypeFilter,
            // Paid in the app from the wallet and held until the guest checks
            // in with their QR (POST .../reservations with payWith WALLET). A
            // day stay is paid to the hotel.
            payAt: dayStay ? 'HOTEL' : 'APP',
            heldUntil: dayStay ? null : 'CHECK_IN',
            // The hotel's cancellation and no-show terms a stay paid now
            // carries (basis points of the stay price; the fee is separate).
            terms: await require('../services/stayPenaltyTerms').termsForBooking(prisma, business, new Date(), { startDatetime: checkInDay }),
            rooms: quoted,
        });
    } catch (err) {
        if (err?.statusCode && err.code) return refuse(res, err);
        return res.status(500).json({ success: false, message: 'Could not price this stay. Try again.' });
    }
};

exports.createHotelReservation = async (req, res) => {
    const prisma = req.app.get('prisma');
    const { bizId } = req.params;
    const { checkInDate, checkOutDate, roomId, productId, partySize, customerNotes, payWith, expectedTotalUsdc, expectedTotalGhs, expectedTerms, stay, day } = req.body || {};
    const selectedRoomId = roomId || productId;
    let dayStay;
    try { dayStay = asksForDay(stay); } catch (err) { return refuse(res, err); }
    // Money kept in Azaman until check-in is a night stay's (stayPaymentService
    // prices nights and holds for them). A day stay is paid to the hotel.
    if (dayStay && payWith != null) {
        return res.status(409).json({
            success: false, code: 'DAY_STAY_PAY_AT_HOTEL', message: 'A day stay is paid to the hotel. Book it, then pay them directly. Nothing was charged.',
        });
    }

    // Paid from the wallet, held until check-in (stayPaymentService): one
    // transaction books, pays and confirms. The route's gates (active
    // account, KYC pay, Idempotency-Key, second factor) ran before this.
    if (payWith != null) {
        if (payWith !== 'WALLET') {
            return res.status(400).json({ success: false, code: 'UNSUPPORTED_PAYMENT_METHOD', message: `Unsupported payment method: ${payWith}.` });
        }
        try {
            const { bookPaidStay } = require('../services/stayPaymentService');
            const result = await bookPaidStay(prisma, {
                bizId,
                roomId: selectedRoomId,
                customerId: req.user.id,
                checkInDate,
                checkOutDate,
                partySize,
                customerNotes,
                expectedTotalUsdc: expectedTotalUsdc ?? null,
                // A cedi stay: the cedi total the guest approved (quote payTotalGhs).
                expectedTotalGhs: expectedTotalGhs ?? null,
                // The cancellation terms the app showed (stay-quote terms).
                expectedTerms: expectedTerms ?? null,
                clientRequestKey: req.get('idempotency-key'),
                financialOperation: res.locals?.financialOperation || null,
            });
            // The owner and the front desk hear of the new stay (best effort, post-commit).
            if (!result.replayed) await require('../services/reservationNotices').newPaidStay(req.app, result.reservation.id);
            return res.status(result.replayed ? 200 : 201).json(result);
        } catch (err) {
            const code = err && typeof err.code === 'string' ? err.code : null;
            if (code === 'GHS_INSUFFICIENT_BALANCE') {
                return res.status(402).json({ success: false, code: 'INSUFFICIENT_BALANCE', message: 'Not enough in your cedi wallet for this stay. Nothing was charged.' });
            }
            if (code === 'INSUFFICIENT_BALANCE') {
                return res.status(402).json({ success: false, code, message: 'Not enough in your wallet for this stay. Nothing was charged.' });
            }
            // The capacity trigger (P2004) or a unique index (P2002) refused
            // the insert: the transaction rolled back, so nothing was charged.
            if (code === 'P2002' || (code === 'P2004' && String(err.message).includes('reservation_'))) {
                return res.status(409).json({ success: false, code: 'BOOKED', message: 'This room was just booked for those dates. Nothing was charged.' });
            }
            // Our own refusals carry a code and an HTTP status.
            if (code && !/^P\d{4}$/.test(code) && Number.isInteger(err.httpStatus) && err.httpStatus >= 400 && err.httpStatus < 500) {
                // STAY_TERMS_CHANGED / _NOT_SHOWN carry the terms in force, to show.
                return res.status(err.httpStatus).json({ success: false, code, message: err.message, ...(err.terms ? { terms: err.terms } : {}), ...(err.kycLimit ? err.kycLimit : {}) });
            }
            // Anything else: never a raw database message, and no claim that
            // nothing was charged (the outcome is not proven). A retry with
            // the same Idempotency-Key cannot pay twice: if the stay was
            // paid, its reservation carries that key and the retry replays it
            // (stayPaymentService), whatever the claim's disposition.
            logger.error({ err: err && err.message, code, bizId }, '[createHotelReservation] paid stay failed');
            return res.status(500).json({
                success: false,
                code: 'PAYMENT_UNCONFIRMED',
                message: 'We could not confirm the payment. Check Orders & bookings before trying again; retrying the same stay never charges twice.',
            });
        }
    }

    if (!selectedRoomId) {
        return res.status(400).json({ success: false, message: 'roomId is required.' });
    }

    let checkInDay = startOfUtcDay(checkInDate);
    let checkOutDay = startOfUtcDay(checkOutDate);
    if (!dayStay && (!checkInDay || !checkOutDay || checkOutDay <= checkInDay)) {
        return res.status(400).json({ success: false, message: 'Check-out must be after check-in.' });
    }
    // The same limits the quote and the paid stay have.
    if (!dayStay && checkInDay < startOfUtcDay(Date.now())) {
        return res.status(400).json({ success: false, code: 'DATES_PAST', message: 'Check-in cannot be in the past.' });
    }
    if (!dayStay && (checkOutDay - checkInDay) / 86400000 > MAX_QUOTE_NIGHTS) {
        return res.status(400).json({ success: false, code: 'STAY_TOO_LONG', message: `A stay can be at most ${MAX_QUOTE_NIGHTS} nights.` });
    }

    const business = await prisma.businessProfile.findUnique({
        where: { bizId },
        select: { id: true, bizId: true, category: true, isSuspended: true, isPausedByOwner: true, ...DAY_STAY_SETTINGS },
    });
    if (!business || business.isSuspended) {
        return res.status(404).json({ success: false, message: 'Business not found.' });
    }
    if (business.isPausedByOwner) {
        return res.status(409).json({ success: false, message: 'This hotel is temporarily unavailable for new bookings.' });
    }
    if (business.category !== 'HOSPITALITY') {
        return res.status(409).json({ success: false, message: 'This business is not configured as a hotel.' });
    }
    if (dayStay) {
        try {
            const { start, end } = readDayStay(business, day, { lastCallMs: GUEST_LAST_CALL_MS });
            [checkInDay, checkOutDay] = [start, end];
        } catch (err) { return refuse(res, err); }
    }

    const room = await prisma.hotelRoom.findFirst({
        where: { id: selectedRoomId, businessProfileId: business.id },
    });
    if (!room) return res.status(404).json({ success: false, message: 'Room not found.' });
    // Out of service for every date. A room occupied or being cleaned today
    // can still be booked for dates it is free (hotelRoomAvailability).
    if (roomAvailability.isOutOfService(room)) {
        return res.status(409).json({ success: false, code: 'ROOM_UNAVAILABLE', message: `Room ${room.roomNumber} is out of service.` });
    }

    const guests = Math.max(parseInt(partySize, 10) || 1, 1);
    if (guests > room.capacity) {
        return res.status(409).json({ success: false, message: `Room ${room.roomNumber} accommodates up to ${room.capacity} guest${room.capacity === 1 ? '' : 's'}.` });
    }

    const block = await roomAvailability.findBlock(prisma, room.id, checkInDay, checkOutDay);
    if (block) {
        return res.status(409).json({ success: false, code: 'BLOCKED', message: block.reason ? `Room unavailable: ${block.reason}` : `Room is unavailable ${dayStay ? 'that day' : 'for those dates'}.` });
    }
    // A guest still in the room keeps it for tonight (a day guest only for their hours). Overlapping bookings
    // are refused by reservationController (and the capacity trigger).
    if (roomAvailability.isHeldTonight(room, checkInDay)
        && roomAvailability.isHeldTonight(room, checkInDay, Date.now(), await roomAvailability.dayGuestsIn(prisma, { businessProfileId: business.id, roomIds: [room.id] }))) {
        return res.status(409).json({ success: false, code: 'OCCUPIED', message: `A guest is still in room ${room.roomNumber}${dayStay ? '' : ' tonight'}.` });
    }

    const nightlyRates = dayStay ? [] : await findNightlyRates(prisma, room, checkInDay, checkOutDay);
    const total = nightlyRates.reduce((sum, night) => sum.add(night.priceUsdc), new Prisma.Decimal(0));
    // Cedis first: a stay with a cedi price for every night is booked in
    // cedis (Reservation.currency GHS, amountGhs), whatever its USDC rate.
    const totalGhs = dayStay ? dayPriceOf(room) : nightlyGhsTotal(nightlyRates);

    if (dayStay && !totalGhs) {
        return res.status(409).json({ success: false, code: 'NO_PRICE', message: roomAvailability.reasonText('NO_PRICE', { dayStay }) });
    }
    if (!totalGhs && total.lte(0)) {
        return res.status(409).json({ success: false, code: 'NO_PRICE', message: 'Room pricing is not configured.' });
    }

    // Delegate the actual Reservation creation to the existing canonical
    // reservation controller so lifecycle/conflict semantics remain centralized.
    req.body = {
        bizId,
        locationId: room.locationId || undefined,
        serviceItemId: room.id,
        startDatetime: checkInDay.toISOString(),
        endDatetime: checkOutDay.toISOString(),
        partySize: guests,
        amountUsdc: totalGhs ? '0' : total.toFixed(8),
        depositUsdc: '0',
        customerNotes: customerNotes || undefined,
    };
    // Set here, by the server's own pricing, never from the request body: a
    // hotel takes a request only with the room and price settled here.
    res.locals = res.locals || {};
    res.locals.hotelStayPriced = true;
    if (dayStay) res.locals.hotelDayStay = true;
    if (totalGhs) res.locals.stayCediAmount = totalGhs.toFixed(2);

    return reservationController.createReservation(req, res);
};
