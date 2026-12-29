// services/dataExport/dataPlan.js
// =============================================================================
// WHAT "DOWNLOAD MY DATA" CONTAINS, AS DATA. One entry per list in the file,
// so it can be read and reviewed as one page. dataFile.js runs it.
//
// THE RULES
//   1. Every column is named here. A column added to a table later is not in
//      the file until someone puts it here, so a secret can never slip in.
//   2. Another person is shown by username only: never a phone number, an
//      email, a legal name, a payment detail or a place. What they wrote to
//      this person in a two-sided chat is included, because it was sent to
//      them. What others wrote in a group is not.
//   3. Row ids are left out by dataFile.js. A refresh token's id is the token.
//   4. A message that was deleted, or that has disappeared, is not included,
//      and neither is the wording a message had before it was edited.
//   5. Every model that holds a person's data is either in SECTIONS or in
//      LEFT_OUT with the reason. __tests__/data-file.test.js fails for a new
//      one until somebody decides.
// =============================================================================
'use strict';

const cipher = require('../crypto/fieldCipher');

const PERSON = Object.freeze({ select: { username: true } });
const BUSINESS = Object.freeze({ select: { businessName: true } });
const NAMED = Object.freeze({ select: { name: true } });

function pick(columns) {
    return Object.fromEntries(columns.trim().split(/\s+/).map((c) => [c, true]));
}
const only = (columns) => ({ select: pick(columns) });

/**
 * @param {string} key      the list's name in the file
 * @param {string} model    the Prisma model
 * @param {Function} where  (userId, now) => filter; always bound to the person
 * @param {string} columns  the columns included, separated by spaces
 * @param {object} [more]
 *   with        related rows, as a Prisma select
 *   shape       (row, userId) => row, for a rule that depends on whose row it
 *               is; null leaves the row out
 *   id          the model's unique column when it is not called `id`
 *   noId        no single unique column; its few rows are read in one go
 *   whenPresent the model may not be in this release's schema yet
 */
function list(key, model, where, columns, more = {}) {
    return Object.freeze({ id: 'id', key, model, where, select: Object.freeze({ ...pick(columns), ...(more.with || {}) }), ...more });
}

const mine = (column) => (u) => ({ [column]: u });
const either = (a, b) => (u) => ({ OR: [{ [a]: u }, { [b]: u }] });
const readable = (now) => [{ deletedAt: null }, { OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] }];

function drop(row, ...columns) {
    const kept = { ...row };
    for (const c of columns) delete kept[c];
    return kept;
}

// A trade carries the payment details of both sides, and the buyer's proof
// picture and payer name. Each side gets their own.
function ownTrade(row, userId) {
    const { userId: buyer, vendorId: vendor } = row;
    if (buyer !== userId) return drop(row, 'buyerPaymentDetails', 'proofUrl', 'senderFiatName');
    return vendor === userId ? { ...row } : drop(row, 'vendorPaymentDetails');
}

/** A sealed value, or null when it was blanked or cannot be opened. */
function opened(sealed) {
    const text = sealed ? cipher.tryDecrypt(sealed) : null;
    return text ? JSON.parse(text) : null;
}

const MESSAGE = 'content createdAt editedAt mediaUrl mediaType';

const SECTIONS = Object.freeze([
    // ── The account and its settings ─────────────────────────────────────────
    list('fuelRequests', 'FuelRequest', mine('userId'), 'locationId grade amountGhs createdAt expiresAt cancelledAt acknowledgedAt'),
    list('devices', 'RefreshToken', mine('userId'), 'userAgent ipAddress createdAt expiresAt revokedAt'),
    list('activityLast30Days', 'AccountEvent', mine('userId'), 'kind door status address device times firstAt at'),
    list('earlierUsernames', 'PastUsername', mine('userId'), 'name leftAt', { noId: true }),
    list('phonesWithPinSignIn', 'TrustedDevice', mine('userId'), 'userAgent ipAddress createdAt lastUsedAt'),
    list('passkeys', 'WebAuthnCredential', mine('userId'), 'name deviceType createdAt lastUsedAt'),
    list('privacyChoices', 'PrivacyChoice', mine('userId'), 'lastSeen readMarks friendRequests groupAdds stories personalFeed updatedAt', { noId: true, whenPresent: true }),
    list('nearbyChoices', 'PresencePreference', mine('userId'), 'nearbyDiscovery notifications personalisation shareWithVenue consentedAt updatedAt', { noId: true }),
    list('storeRewardChoices', 'StoreRewardPreference', mine('userId'), 'nameInDraw notify updatedAt', { noId: true }),
    list('chatEncryptionDevices', 'E2eeDevice', mine('userId'), 'isActive createdAt'),
    list('azamanTeamRoles', 'AzamanTeamRole', mine('userId'), 'role givenAt', { noId: true }),
    list('earlyAccess', 'EarlyAccessSignup', mine('userId'), 'feature email phone createdAt'),
    list('deletionRequests', 'AccountDeletionRequest', mine('userId'), 'status reasonCode requestedAt scheduledFor cancelledAt completedAt'),
    list('accountFeedback', 'AccountFeedback', mine('userId'), 'textReason audioFileUrl createdAt'),
    list('notifications', 'Notification', mine('userId'), 'title body category isRead createdAt'),
    list('savedAddresses', 'CustomerAddress', mine('userId'), 'label line1 area city landmark phone latitude longitude isDefault createdAt'),

    // ── People ───────────────────────────────────────────────────────────────
    list('friends', 'Friendship', either('requesterId', 'addresseeId'), 'requesterId status message localNicknames encryptionRequired createdAt', {
        with: { requester: PERSON, addressee: PERSON },
        shape(row, userId) {
            // An old block kept in the status says nothing of who made it.
            if (row.status === 'BLOCKED') return null;
            const asked = row.requesterId === userId;
            return {
                person: asked ? row.addressee : row.requester,
                encryptionRequired: row.encryptionRequired,
                requestedBy: asked ? 'YOU' : 'THEM',
                status: row.status,
                message: row.message,
                nicknameYouGave: row.localNicknames?.[String(userId)] ?? null,
                createdAt: row.createdAt,
            };
        },
    }),
    list('contacts', 'Contact', mine('userId'), 'nickname createdAt', { with: { savedUser: PERSON } }),
    list('blocked', 'UserBlock', mine('blockerId'), 'createdAt', { with: { blocked: PERSON } }),
    list('reportsYouMade', 'ContentReport', mine('reporterId'), 'targetType reason details status createdAt'),
    list('hiddenByAzaman', 'ContentHide', mine('targetUserId'), 'targetType reason hiddenAt putBackAt'),
    list('closeFriends', 'StoryCloseFriend', mine('userId'), 'addedAt', { with: { friend: PERSON } }),

    // ── Messages ─────────────────────────────────────────────────────────────
    list('directMessages', 'DirectMessage', (u, now) => ({ AND: [either('senderId', 'receiverId')(u), ...readable(now)] }),
        `messageType ${MESSAGE} isRead forwardedFromUser`, {
            with: { sender: PERSON, receiver: PERSON },
            // Who first wrote a forwarded message is not this person's data.
            shape: ({ forwardedFromUser, ...row }) => ({ ...row, forwarded: Boolean(forwardedFromUser) }),
        }),
    list('tradeAndBusinessMessages', 'Message',
        (u, now) => ({ AND: [{ OR: [{ senderId: u }, { conversation: { participants: { some: { id: u } } } }] }, ...readable(now)] }),
        `messageType tradeId ${MESSAGE}`, { with: { sender: PERSON, conversation: only('type') } }),
    list('ticketMessages', 'TicketMessage',
        (u) => ({ AND: [{ ticket: { OR: [{ creatorId: u }, { counterpartyId: u }] } }, { deletedAt: null }] }),
        `type ${MESSAGE}`, { with: { sender: PERSON, ticket: NAMED } }),
    list('groupMessagesYouSent', 'GroupMessage', (u, now) => ({ AND: [{ senderId: u }, ...readable(now)] }), `type ${MESSAGE}`, { with: { group: NAMED } }),
    list('teamMessages', 'BusinessTeamMessage', either('senderId', 'recipientId'), 'text createdAt readAt', {
        with: { sender: PERSON, recipient: PERSON, businessProfile: BUSINESS },
    }),
    list('supportConversations', 'SupportConversation', mine('userId'), 'number kind topic status createdAt', {
        whenPresent: true, with: { messages: { ...only('from text imageUrl createdAt'), where: { from: { not: 'NOTE' } } } }, // staff notes stay out
    }),
    list('groups', 'GroupMember', mine('userId'), 'role joinedAt removedAt', { with: { group: only('name description createdAt') } }),
    list('groupJoinRequests', 'GroupJoinRequest', either('proposerId', 'targetUserId'), 'status decidedAt createdAt', {
        with: { group: NAMED, proposer: PERSON, target: PERSON },
    }),
    list('chatSettings', 'ChatPreference', mine('userId'), 'mutedAt archivedAt storiesMutedAt createdAt', { with: { group: NAMED } }),
    list('calls', 'CallLog', either('callerId', 'calleeId'), 'type status startedAt endedAt durationSec createdAt', { with: { caller: PERSON, callee: PERSON } }),

    // ── Stories ──────────────────────────────────────────────────────────────
    list('stories', 'Story', mine('userId'), 'mediaUrl caption audience createdAt expiresAt'),
    list('storyHighlights', 'StoryHighlight', mine('userId'), 'title coverUrl createdAt'),
    list('storiesYouViewed', 'StoryView', mine('viewerId'), 'viewedAt', { with: { story: { select: { user: PERSON } } } }),
    list('eventLikes', 'StayEventLike', mine('userId'), 'storyId createdAt', { noId: true }),
    list('eventResponses', 'StayEventRsvp', mine('userId'), 'storyId createdAt admittedAt', { noId: true }),
    list('storyReactions', 'StoryReaction', mine('userId'), 'emoji createdAt', { with: { story: { select: { user: PERSON } } } }),

    // ── Orders and bookings ──────────────────────────────────────────────────
    list('orders', 'BusinessOrder', mine('customerId'),
        `orderRef status title description currency amountGhs amountUsdc discountAmount promotionCode paymentMethod paymentMode
         fulfilment shopStage customerNotes deliveryNotes deliveryAddress cancelReason cancelNote createdAt deliveredAt completedAt cancelledAt`, {
            with: {
                businessProfile: BUSINESS,
                items: only('name quantity unitPriceGhs lineTotalGhs unitPrice lineTotal notes'),
                orderTracking: only('deliveryAddress estimatedArrival actualArrival'),
                steps: { ...only('step backTo createdAt'), orderBy: { createdAt: 'asc' } },
            },
        }),
    list('orderProblems', 'ShopOrderProblem', mine('customerId'), 'what wants note status answerNote amountGhs createdAt answeredAt', { with: { order: only('orderRef') } }),
    list('tillReceipts', 'TillReceipt', mine('customerId'), 'keptBy keptAt', {
        id: 'orderId',
        with: { order: { select: { ...pick('orderRef status currency amountGhs completedAt cancelledAt'), businessProfile: BUSINESS, items: only('name quantity unitPriceGhs lineTotalGhs notes') } } },
    }),
    // Export the buyer's price history. Cart lines are JSON, so select
    // their public fields explicitly as well as the columns of the row.
    list('cartOffers', 'CartOffer', mine('customerId'),
        'items subtotalGhs totalGhs offeredTotalGhs createdAt offeredAt expiresAt consumedAt', {
            shape: row => ({
                ...row,
                items: Array.isArray(row.items) ? row.items.filter(item => item && typeof item === 'object')
                    .map(({ name, quantity, variants, unitGhs }) => ({ name, quantity, variants, unitGhs })) : [],
            }),
        }),
    list('orderQuotes', 'ShopOrderQuote', mine('buyer'), 'original total created expiresAt decision decidedAt', { noId: true, with: { order: only('orderRef') } }),
    list('orderReceipts', 'ShopReceipt', mine('buyer'), 'amount created updated', { id: 'orderId', with: { order: only('orderRef') } }),
    list('paymentsToBusinesses', 'OutsidePayment', mine('payer'), 'kind amount received status test createdAt confirmedAt refundState refundAmount refundReference refundOwedAt refundSentAt refundReceivedAt', {
        whenPresent: true,
        with: {
            profile: BUSINESS,
            attempts: { ...only('number proof due details status received reason note createdAt reviewedAt'), orderBy: { number: 'asc' } },
            refunds: { ...only('number amount method sentOn reference state sentAt answeredAt'), orderBy: { number: 'asc' } },
        },
        // What the person sent, and what the business answered. Both are sealed.
        shape: ({ attempts, refunds = [], refundReference, ...row }) => ({
            ...row,
            refundReference: opened(refundReference),
            proofs: attempts.map(({ details, note, status, received, reason, reviewedAt, ...sent }) => ({
                ...sent, details: opened(details), answer: reviewedAt ? { status, received, reason, note: opened(note), at: reviewedAt } : null,
            })),
            sentBack: refunds.map(({ reference, ...sent }) => ({ ...sent, reference: opened(reference) })),
        }),
    }),
    list('stayBookings', 'Reservation', mine('customerId'),
        `reservationRef status startDatetime endDatetime dayStay partySize currency amountGhs depositGhs penaltyAmountGhs amountUsdc depositUsdc
         cancellationPolicy customerNotes cancelReason createdAt confirmedAt checkedInAt checkedOutAt cancelledAt`,
        { with: { businessProfile: BUSINESS } }),
    list('rideBookings', 'TransitBooking', mine('customerId'),
        `bookingRef status pickupAddress dropoffAddress pickupLatitude pickupLongitude dropoffLatitude dropoffLongitude scheduledAt
         pickupTime dropoffTime currency amountGhs feeGhs penaltyAmountGhs amountUsdc feeUsdc customerNote rating reviewComment
         cancelReason createdAt checkedInAt`, {
            with: { businessProfile: BUSINESS, trip: only('routeName origin destination departureAt arrivalAt') },
        }),
    list('rideSearches', 'RideSearchHistory', mine('ownerId'), 'routes updatedAt', { noId: true }),
    list('tableBookings', 'TableBooking', mine('customerId'), 'bookingRef guestName phone partySize startsAt endsAt status note seatedAt cancelledAt createdAt'),
    list('waitlistEntries', 'RestaurantWaitlistEntry', mine('customerId'), 'partyName phone partySize status notifiedAt seatedAt createdAt', { with: { businessProfile: BUSINESS } }),
    list('tableBills', 'DineInTab', mine('customerId'),
        `status openedAt closedAt partySize currency subtotalGhs taxTotalGhs tipGhs grandTotalGhs subtotalUsdc taxTotalUsdc tipUsdc
         grandTotalUsdc paymentMethod`, {
            with: { businessProfile: BUSINESS, items: only('name quantity unitPriceGhs lineTotalGhs addedAt') },
        }),
    list('tablesYouJoined', 'DineInTabGuest', mine('userId'), 'status joinedAt endedAt', { with: { dineInTab: { select: { businessProfile: BUSINESS } } } }),
    list('invoices', 'BusinessInvoice', mine('customerId'),
        `invoiceRef status currency subtotalGhs taxTotalGhs tipGhs billTotalGhs customerPaidGhs billTotalUsdc customerPaidUsdc
         customerNote paymentMethod dueDate sentAt paidAt voidedAt createdAt`,
        { with: { businessProfile: BUSINESS } }),
    list('sharedBillsYouOwn', 'SharedBill', mine('ownerId'), 'subjectType currency subtotalGhs taxTotalGhs totalGhs paidGhs splitMode status createdAt paidAt'),
    list('sharedBillShares', 'SharedBillShare', mine('userId'), 'amountGhs status paidAt createdAt'),
    list('sharedBillPayments', 'SharedBillPayment', mine('payerId'), 'amountGhs feeGhs receiptRef createdAt'),
    list('sharedBillPayRequests', 'SharedBillPayRequest', either('requesterId', 'payerId'), 'requesterId amountGhs status createdAt respondedAt', {
        shape: ({ requesterId, ...row }, userId) => ({ askedBy: requesterId === userId ? 'YOU' : 'THEM', ...row }),
    }),
    list('tickets', 'Ticket', either('creatorId', 'counterpartyId'), 'name type targetAmount targetCurrency memo status createdAt closedAt cancelledAt', {
        with: { creator: PERSON, counterparty: PERSON, businessProfile: BUSINESS },
    }),
    list('heldPayments', 'SmartEscrow', either('payerId', 'payeeId'),
        'status currency amountGhs feeGhs amountUsdc feeUsdc deliveryTerms dueDate fundedAt settledAt refundedAt createdAt', { with: { payer: PERSON, payee: PERSON } }),
    list('disputesYouRaised', 'EscrowDispute', mine('raisedById'), 'reason evidenceUrls status ruling resolvedAt createdAt'),

    // ── Businesses, as a customer, a colleague or the owner ──────────────────
    list('reviewsYouWrote', 'BusinessReview', mine('reviewerId'), 'rating comment photoUrls businessResponse businessResponseAt createdAt', { with: { businessProfile: BUSINESS } }),
    list('businessesYouFollow', 'BusinessFollower', mine('customerId'), 'createdAt newsOff', { with: { businessProfile: BUSINESS } }),
    list('savedBusinesses', 'BusinessBookmark', mine('customerId'), 'createdAt', { with: { businessProfile: BUSINESS } }),
    list('savedProducts', 'SavedProduct', mine('userId'), 'createdAt', {
        noId: true, whenPresent: true, with: { product: { select: { name: true, businessProfile: BUSINESS } } },
    }),
    list('recommendationAnswers', 'BusinessRecommendationFeedback', mine('userId'), 'feedbackType createdAt', { with: { businessProfile: BUSINESS } }),
    list('itemsYouLookedAt', 'ItemInterest', mine('userId'),
        'seenCount openedCount askedCount lastSeenAt lastOpenedAt lastAskedAt savedAt hiddenAt createdAt', {
            noId: true, whenPresent: true, with: { product: { select: { name: true, businessProfile: BUSINESS } } },
        }),
    list('loyaltyCards', 'LoyaltyCard', mine('userId'), 'stampsCollected pointsBalance currentTier totalRewardsRedeemed lastStampAt redeemedAt createdAt'),
    list('storeRewards', 'StoreRewardGrant', mine('userId'), 'source faceValueCedi discountCedi status grantedAt expiresAt redeemedAt revokedAt'),
    list('customerRecord', 'CustomerTrustScore', mine('customerId'), 'totalBookings completedBookings noShowCount noShowRate trustLevel lastUpdated'),
    list('visits', 'PresenceSession', mine('userId'), 'role method startedAt lastSeenAt endedAt', { with: { businessProfile: BUSINESS } }),
    list('visitEvents', 'PresenceEvent', mine('userId'), 'eventType occurredAt'),
    list('businessesYouOwn', 'BusinessProfile', mine('userId'),
        `bizId businessName category subcategory description website logoUrl coverPhotoUrl phoneNumber contactEmail address country
         isVerified kybStatus createdAt`),
    list('businessGroupsYouOwn', 'BusinessGroup', mine('ownerUserId'), 'name createdAt'),
    list('businessAccess', 'BusinessCollaborator', mine('userId'), 'status createdAt approvedAt expiresAt revokedAt'),
    list('jobs', 'BusinessEmployee', mine('userId'),
        `title department role status payrollType salaryAmountGhs hourlyRateGhs salaryAmount hourlyRate paymentPreference totalShifts totalHours lateCount noShowCount
         hireDate terminationDate createdAt`, { with: { businessProfile: BUSINESS } }),
    list('shifts', 'Shift', mine('userId'), 'shiftDate startTime endTime breakMinutes status clockInTime clockOutTime actualMinutes isLate lateMinutes shiftLabel', { with: { businessProfile: BUSINESS } }),
    list('shiftSwapsYouAskedFor', 'ShiftSwap', mine('requestingUserId'), 'status reason requestedAt respondedAt'),
    list('timeOff', 'TimeOffRequest', mine('userId'), 'type status startDate endDate reason managerNote isEmergency createdAt'),
    list('pay', 'PayrollRecord', mine('userId'),
        `period payrollType grossAmountGhs netAmountGhs baseAmountGhs overtimeAmountGhs grossAmount netAmount baseAmount overtimeAmount bonusAmount tipsAmount deductionAmount ewaDeduction taxAmount
         totalHours overtimeHours status paidAt createdAt`, { with: { businessProfile: BUSINESS } }),
    list('workFeedbackYouGave', 'EmployeeFeedback', mine('givenByUserId'), 'rating tags comment isAnonymous createdAt'),
    list('roomTasks', 'HotelHousekeepingTask', mine('userId'), 'taskType status assignedAt startedAt completedAt'),
    list('driving', 'DriverAssignment', mine('userId'), 'assignmentDate role shiftLabel status routeName departureTime checkedInAt startedAt completedAt'),
    list('parcelRequests', 'ParcelRequest', mine('userId'), 'description size weightKg fragile createdAt cancelledAt acceptedAt declinedAt declineReason'),
    list('parcels', 'CargoParcel', either('senderUserId', 'receiverUserId'), 'waybillNumber description status loadedAt deliveredAt createdAt', { with: { businessProfile: BUSINESS } }),

    // ── Money ────────────────────────────────────────────────────────────────
    list('transactions', 'TransactionHistory', mine('userId'), 'type status amountGhs amountUsdc feeUsdc settlementCurrency txHash providerRef createdAt'),
    list('withdrawals', 'Withdrawal', mine('userId'), 'status amountGhs amount settlementCurrency payoutMethod network destination totalGasFee createdAt'),
    list('transfers', 'PeerTransfer', either('senderId', 'receiverId'), 'amount currency reference type status createdAt', { with: { sender: PERSON, receiver: PERSON } }),
    list('paymentRequests', 'PaymentRequest', either('requesterId', 'recipientId'), 'mode status amountExact currency expiresAt resolvedAt createdAt', { with: { requester: PERSON, recipient: PERSON } }),
    list('chatMoney', 'ConversationMoneyTicket', either('requesterId', 'counterpartyId'), 'requesterId kind amount currency status createdAt', {
        shape: ({ requesterId, ...row }, userId) => ({ startedBy: requesterId === userId ? 'YOU' : 'THEM', ...row }),
    }),
    list('unmatchedPayments', 'UnresolvedInboundFund', mine('userId'), 'source amount currency status resolvedAt createdAt'),
    list('savedMobileMoney', 'SavedMomoAccount', mine('userId'), 'nickname provider phoneNumber isPrimary lastUsedAt createdAt'),
    list('savedBankAccounts', 'SavedBankBeneficiary', mine('userId'), 'nickname bankName accountNumberMasked status isPrimary createdAt'),
    list('savedBillAccounts', 'SavedServiceAccount', mine('userId'), 'serviceCode providerCode nickname accountMask reminderDayOfMonth lastUsedAt createdAt'),
    list('savedWallets', 'SavedWallet', mine('userId'), 'label address network provider createdAt'),
    list('payoutDestinations', 'PayoutDestination', mine('userId'), 'nickname destinationType destinationAddress isDefault createdAt'),
    list('depositAddresses', 'WalletAddress', mine('userId'), 'network asset address status createdAt'),
    list('currencyBalances', 'CurrencyWallet', mine('userId'), 'currency balance isDefault createdAt updatedAt'),
    list('currencyConversions', 'CurrencyConversion', mine('userId'), 'fromCurrency toCurrency fromAmount toAmount rate feeUsdc createdAt'),
    list('savingsGoals', 'SavingsGoal', mine('userId'), 'name targetAmountGhs currentAmountGhs frequencyAmount frequency startDate endDate status streakCount totalDeposits createdAt'),
    list('savingsDeposits', 'SavingsDeposit', mine('userId'), 'amountGhs amountUsdc type status createdAt', { with: { goal: NAMED } }),
    list('vaults', 'Vault', mine('userId'), 'name targetAmountUsdc currentAmountUsdc status startDate maturityDate completedAt brokenAt createdAt'),
    list('vaultDeposits', 'VaultDeposit', mine('userId'), 'amountUsdc type status createdAt', { with: { vault: NAMED } }),
    list('sharedVaults', 'SharedVaultMember', mine('userId'), 'role contributedUsdc joinedAt', { with: { sharedVault: only('name status createdAt') } }),
    list('roundUp', 'RoundUpSettings', mine('userId'), 'enabled totalSavedUsdc multiplier createdAt'),
    list('scheduledPayments', 'SmartRoute', mine('userId'), 'name action amountUsdc frequency dayOfMonth status startDate endDate nextRunAt lastRunAt totalRuns createdAt'),
    list('scheduledPaymentRuns', 'SmartRouteRun', mine('userId'), 'action status amountGhs amountUsdc failureReason createdAt'),
    list('rateAlerts', 'RateAlert', mine('userId'), 'targetRate direction ratePair isActive triggeredAt note createdAt'),
    list('creditScores', 'CreditScoreSnapshot', mine('userId'), 'score rating band calculatedAt'),

    // ── Susu ─────────────────────────────────────────────────────────────────
    list('susu', 'SusuMember', mine('userId'), 'cycleSlot status contractAcceptedAt defaultedAt', {
        with: { susu: { select: { status: true, contributionUsdc: true, frequency: true, startDate: true, groupChat: NAMED } } },
    }),
    list('susuContributions', 'SusuContribution', mine('userId'), 'amountUsdc status collectedAt shortfall', { with: { cycle: only('cycleNumber collectionDate') } }),
    list('susuPayouts', 'SusuCycle', mine('payoutUserId'), 'cycleNumber payoutAmount feeUsdc status collectionDate paidOutAt'),
    list('susuInvites', 'SusuInvite', either('inviterId', 'inviteeUserId'), 'channel status expiresAt redeemedAt createdAt', { with: { inviter: PERSON, invitee: PERSON } }),
    list('susuAgreements', 'LiabilityAcceptance', mine('userId'), 'contractVersion acceptedAt ipAddress userAgent acknowledgedClauses'),
    list('vouchesYouGave', 'VouchRecord', mine('voucherId'), 'relationship durationKnown reasonForTrust status submittedAt', { with: { invitee: PERSON } }),
    // Not who failed to pay: that is their own affair.
    list('vouchPenalties', 'VoucherSlashLog', mine('voucherId'), 'azmDeducted trustRatingBefore trustRatingAfter appliedAt'),
    list('susuCurrencyConversions', 'CrossBorderFxSnapshot', mine('userId'), 'fromCurrency toCurrency localAmount baseAmount rate fee createdAt'),

    // ── Exchange ─────────────────────────────────────────────────────────────
    list('trades', 'Trade', either('userId', 'vendorId'),
        `id userId vendorId type status crypto amountCrypto amountFiat currency rate paymentMethod proofUrl senderFiatName
         buyerPaymentDetails vendorPaymentDetails createdAt paidAt completedAt`, {
            with: { user: PERSON, vendor: PERSON },
            shape(row, userId) {
                // The number is how the person knows a trade, and how its messages name it.
                const { id: tradeId, ...rest } = drop(ownTrade(row, userId), 'userId', 'vendorId');
                return { tradeId, ...rest };
            },
        }),
    list('ads', 'Ad', mine('vendorId'), 'type crypto pricePerUSD margin minLimit maxLimit paymentMethod terms status createdAt archivedAt'),
    list('adQueue', 'TradeQueue', mine('buyerId'), 'status joinedAt'),
    list('adActivity', 'AdInteraction', mine('userId'), 'type createdAt'),
    list('adBids', 'AzmAuctionBid', mine('vendorId'), 'bidAmountAzm status rank azmBurned boostedUntil createdAt'),
    list('tradePaymentAccounts', 'TradeAccount', mine('userId'), 'methodType accountDetails adminVerificationStatus archivedAt createdAt'),
    list('tradeReviewsYouWrote', 'Review', mine('reviewerId'), 'tradeId isPositive comment createdAt'),
    list('tradeReviewsAboutYou', 'Review', mine('revieweeId'), 'tradeId isPositive comment createdAt'),
    list('vendorApplications', 'VendorApplication', mine('userId'),
        `status legalName dateOfBirth country idType addressStreet addressCity addressRegion addressPostal sourceOfFunds
         sourceOfFundsOther monthlyVolumeEstimate previousPlatforms paymentMethods rejectionReason reviewedAt createdAt`),
    list('vendorAchievements', 'VendorAchievement', mine('userId'), 'name description tier xpAwarded unlockedAt'),
    list('badges', 'Badge', (u) => ({ users: { some: { id: u } } }), 'name description'),
    list('leaderboard', 'LeaderboardRecord', mine('userId'), 'weekStartDate totalVolume rank'),
    list('marketOrders', 'OrderBookOrder', mine('userId'), 'pair side type price quantity remainingQuantity status createdAt'),

    // ── AZM ──────────────────────────────────────────────────────────────────
    list('azmEarned', 'AzmRewardLog', mine('userId'), 'amount reason source balanceAfter createdAt'),
    list('azmSpent', 'AzmSpendLog', mine('userId'), 'amount reason source balanceAfter createdAt'),
    list('azmGifts', 'AzmGift', either('senderId', 'receiverId'), 'amount type message createdAt', { with: { sender: PERSON, receiver: PERSON } }),
    list('azmConversions', 'AzmConversionLog', mine('userId'), 'azmAmount usdcAmount rate createdAt'),
    list('azmStakes', 'AzmStake', mine('userId'), 'amountAzm status stakedAt unstakeRequestedAt completedAt'),
    list('votes', 'GovernanceVote', mine('userId'), 'vote votingPower createdAt', { with: { proposal: only('title') } }),
]);

const SECRET = 'a sign-in secret or a spent code';
const LEDGER = 'bookkeeping behind payments that are already listed';
const STAFF = 'a staff record; the person appears as the one who acted';
const BUSINESS_RECORD = 'a record of the business; the person appears as the one who acted';
const TECHNICAL = 'a technical marker that says nothing about the person';

// A name may be here before its table is: the test asks only that every table
// in the schema has a decision.
const LEFT_OUT = Object.freeze({
    AuthenticatorBackupCodes: SECRET, PasswordReset: SECRET, TotpStepClaim: SECRET, ActionStepUpGrant: SECRET,
    PresenceChallenge: SECRET, E2eeOneTimePreKey: SECRET,
    FriendEncryptionConsent: 'internal device enrollment references, including the other person’s approval. Conversation mode is exported with friends',
    DirectDeviceDelivery: 'private device identifiers and receipt times used to deduplicate delivery of the listed messages',

    FinancialOperation: LEDGER, CustodyAccount: LEDGER, CustodyExecution: LEDGER, OnchainSweep: LEDGER, ModelBSettlement: LEDGER,
    JournalEntry: LEDGER, LedgerAccount: LEDGER, LedgerTransaction: LEDGER, RestrictedObligation: LEDGER, OrderBookTrade: LEDGER,
    StoreRewardEvent: 'the history behind rewards that are already listed',
    ShoppingCode: SECRET,
    FuelBoardEntry: 'what a fuel station said it has and its price; it belongs to the station',
    TillBasket: 'a basket while it was being rung up, kept for a day; what was bought is in tillReceipts',
    BrowseSession: 'the order things were shown in, made from itemsYouLookedAt and orders and kept for a day',
    ItemSignalBatch: 'random names of messages from the app; what they said is in itemsYouLookedAt',

    FraudAssessment: 'a safety check; showing how a person is scored would help fraud',
    ExternalReceivingMethod: 'kept encrypted; shown in the app where the person saved it',
    ExternalPayment: 'kept encrypted with the payment details of both sides; shown in the chat it belongs to',
    ExternalPaymentEvent: 'the history of ExternalPayment, with proof pictures of both sides',
    ShopReceivingAccount: 'kept encrypted; shown in the business portal',
    ShopReceivingAccountVersion: 'earlier details of ShopReceivingAccount, kept encrypted with the payments made to them',

    DevicePairing: BUSINESS_RECORD, ShopReceiptGrant: BUSINESS_RECORD, ShopPaymentActivity: BUSINESS_RECORD, BusinessPayoutRequest: BUSINESS_RECORD,
    StockTransfer: BUSINESS_RECORD, StockTransferAction: BUSINESS_RECORD,
    SupplierStatementEntry: BUSINESS_RECORD, PurchaseOrder: BUSINESS_RECORD, BusinessExpenseNote: BUSINESS_RECORD, StockCount: BUSINESS_RECORD, DineInTabLineSplit: BUSINESS_RECORD, KitchenOrder: BUSINESS_RECORD,
    FloorHandover: 'shared workplace record linking a table and both workers’ shifts; personal shifts are exported separately',
    DutyHandover: 'shared workplace record linking room or stock duties and both workers’ shifts; personal shifts and room tasks are exported separately',
    KitchenControl: BUSINESS_RECORD, PresenceBeacon: BUSINESS_RECORD, BusinessRole: BUSINESS_RECORD, EmployeeRoleAssignment: BUSINESS_RECORD,
    VehiclePaper: BUSINESS_RECORD, CargoParcelEvent: BUSINESS_RECORD,
    VehicleRepairReceipt: BUSINESS_RECORD, VehicleRepairReceiptCorrection: BUSINESS_RECORD, VehicleRepairEvent: BUSINESS_RECORD,
    BusinessVerificationDocument: BUSINESS_RECORD,

    OutsidePaymentAttempt: 'listed inside paymentsToBusinesses',
    OutsidePaymentRefund: 'listed inside paymentsToBusinesses',
    OutsidePaymentPicture: 'pictures the person sent; each opens in the app from the bill it belongs to',

    DineInTabItem: 'listed inside tableBills', OrderTracking: 'listed inside orders', ShopOrderStep: 'listed inside orders', GroupChat: 'listed inside groups',
    SusuGroup: 'listed inside susu', SharedVault: 'listed inside sharedVaults', SupportMessage: 'listed inside supportConversations',
    Conversation: 'its messages are listed', BusinessConversation: 'its messages are listed',

    GroupReadCursor: TECHNICAL, MessageStar: TECHNICAL, ChangelogView: TECHNICAL, TransitSeatHold: TECHNICAL,
    TransitSeatHoldTally: TECHNICAL, CrossBorderSusuConfig: TECHNICAL,

    AuditLog: STAFF, AdminSettingsAuditLog: STAFF, ColdStorageLog: STAFF, CorporatePurchaseLog: STAFF, ProfitWithdrawalLog: STAFF,
    AdminMoneySettingRevision: STAFF, AccessChangeLog: STAFF, StoreRewardLimits: STAFF, StoreRewardDraw: STAFF, OrderExpirySetting: STAFF,
    LaunchEditionSetting: STAFF, AccountDeletionSetting: STAFF, DisputeResolution: STAFF, AdminApprovalRequest: STAFF, AdminWarRoomAlert: STAFF,
    AdminRoleAssignment: STAFF, LiabilityContractVersion: STAFF, GovernanceProposal: STAFF, SupportAgent: STAFF, SupportShift: STAFF,
});

// The person's own row, by name. Never: password, twoFactorSecret, pinHash,
// idNumber, the ID pictures, fcmToken, phoneHash, or how the account is judged.
const ACCOUNT = Object.freeze(pick(`
    username displayName azamanId bio email phoneNumber phoneVerified country legalName idType kycStatus role profilePictureUrl
    createdAt lastLoginAt loginStreak preferredCurrency selectedTheme customShortcuts notificationPrefs settingsPreferences discoverable
    isTwoFactorEnabled googleId appleId howHeard howHeardDetail onboardingInterests influencerCode referredByCode referralAppliedAt
    proofOfResidencyStatus proofOfResidencySubmittedAt nativeGhsBalance availableBalance escrowLockedBalance azmBalance
    equippedCardSkin ownedCardSkins loyaltyTier tradesCompleted positiveReviews negativeReviews paymentDetails moolrePaymentId
    tatumPolygonAddress
`));

// Said at the top of the file, in plain words.
const NOT_INCLUDED = Object.freeze([
    'Your password, PIN, authenticator key and sign-in codes. Nobody should ever receive those in a file.',
    'Your ID number and the pictures you sent to prove who you are. Ask support for these.',
    'Messages that were deleted or have disappeared, and what other people wrote in groups.',
    'Other people\'s phone numbers, emails and payment details. People are shown by username only.',
    'Payments you recorded outside Azaman and your saved receiving details, which are kept encrypted. Open them in the app.',
    'The orders, staff and customers of a business you own. Those are in the business portal.',
    'Checks Azaman makes to prevent fraud, and the bookkeeping behind payments already listed here.',
]);

module.exports = { SECTIONS, LEFT_OUT, ACCOUNT, NOT_INCLUDED, ownTrade };
