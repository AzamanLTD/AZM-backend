// services/accountDeletion/erasurePlan.js
// =============================================================================
// WHAT AN ERASURE DOES, AS DATA. Every statement the worker can run against a
// person's data is listed here and nowhere else, so it can be read, tested and
// reviewed as one page.
//
// THE RULES
//   1. The "User" row is never deleted. It is rewritten in place (userStatement)
//      so nothing that points at it, and no financial row, ever loses its owner.
//      After the rewrite the row holds no name, contact, credential or identity
//      document, and is keyed by an opaque reference.
//   2. Money rows are never touched: no delete, no update, in any table in
//      PROTECTED_MODELS. They stay keyed to the same user id, which by then
//      identifies nobody. Statements that name a protected model are refused when
//      this file loads, and again when a statement runs.
//   3. A statement is either DELETE (the row is personal and nobody else needs it
//      or a financial record does not depend on it) or UPDATE (the row belongs
//      partly to someone else, such as a message in another person's inbox, so
//      the person's words and files go and the row stays).
//   4. Every model that has a relation to User is classified in CLASSIFICATION,
//      and a test fails when a new one is added without a decision, so a table
//      cannot quietly keep a deleted person's data.
//
// Statements run in one transaction (erasureService), so an error in any one
// leaves everything as it was.
// =============================================================================
'use strict';

const crypto = require('crypto');
const { Prisma } = require('@prisma/client');

// A JSON column cannot be set to a plain null in Prisma; DbNull is the database NULL.
const JSON_NULL = (Prisma && Prisma.DbNull) || null;
const GONE = 'Deleted user';

const ACTION = Object.freeze({
    ERASE: 'ERASE',                       // rows are deleted
    SCRUB: 'SCRUB',                       // rows stay, personal columns are blanked
    RETAIN_FINANCIAL: 'RETAIN_FINANCIAL', // money, ledger or obligation record: kept untouched
    RETAIN_SHARED: 'RETAIN_SHARED',       // shared with other people: kept, now linked to an anonymous account
    RETAIN_ADMIN: 'RETAIN_ADMIN',         // staff or audit record: kept
});

const L = (action, why) => ({ action, why });
const FIN = 'a money, ledger or obligation record; kept as the law requires, keyed to the user id, which identifies nobody after erasure';
const SHARED = 'also belongs to another person or a business; kept, and now points at an anonymous account';

// Every model with a relation to User, and every model with a plain user id
// column, with the decision and the reason. test: accountDeletion.plan.test.js
const CLASSIFICATION = Object.freeze({
    // ── Personal and private: deleted ────────────────────────────────────────
    RefreshToken: L(ACTION.ERASE, 'sign-in sessions'),
    WebAuthnCredential: L(ACTION.ERASE, 'passkeys'),
    TotpStepClaim: L(ACTION.ERASE, 'spent authenticator codes of this person'),
    Contact: L(ACTION.ERASE, 'the person\'s address book, and entries other people saved of them'),
    Notification: L(ACTION.ERASE, 'the person\'s inbox'),
    CustomerAddress: L(ACTION.ERASE, 'saved delivery addresses'),
    E2eeDevice: L(ACTION.ERASE, 'chat encryption device keys'),
    E2eeOneTimePreKey: L(ACTION.ERASE, 'chat encryption one-time keys'),
    PresenceChallenge: L(ACTION.ERASE, 'presence check data'),
    PresenceSession: L(ACTION.ERASE, 'presence check data'),
    PresencePreference: L(ACTION.ERASE, 'presence check settings'),
    PresenceEvent: L(ACTION.ERASE, 'presence check history'),
    ChatPreference: L(ACTION.ERASE, 'chat settings'),
    ChangelogView: L(ACTION.ERASE, 'what the person has read'),
    RateAlert: L(ACTION.ERASE, 'rate alerts'),
    SavedMomoAccount: L(ACTION.ERASE, 'saved mobile money numbers'),
    SavedServiceAccount: L(ACTION.ERASE, 'saved bill accounts'),
    SavedBankBeneficiary: L(ACTION.ERASE, 'saved bank accounts'),
    SavedWallet: L(ACTION.ERASE, 'saved wallet addresses'),
    PayoutDestination: L(ACTION.ERASE, 'saved payout destinations'),
    AccountFeedback: L(ACTION.ERASE, 'the reason the person gave for leaving'),
    EarlyAccessSignup: L(ACTION.ERASE, 'waitlist sign-ups'),
    StoryView: L(ACTION.ERASE, 'stories the person viewed'),
    StoryReaction: L(ACTION.ERASE, 'story reactions'),
    StoryHighlight: L(ACTION.ERASE, 'story highlights'),
    StoryCloseFriend: L(ACTION.ERASE, 'close-friends lists, both directions'),
    BusinessFollower: L(ACTION.ERASE, 'businesses the person follows'),
    BusinessBookmark: L(ACTION.ERASE, 'saved businesses'),
    BusinessRecommendationFeedback: L(ACTION.ERASE, 'recommendation feedback'),

    // ── Shared rows: the person's words, files and identity details are blanked ──
    User: L(ACTION.SCRUB, 'rewritten in place by userStatement; never deleted'),
    Ad: L(ACTION.SCRUB, 'exchange ads are archived and their free text removed; trades that used them are untouched'),
    TradeAccount: L(ACTION.SCRUB, 'payment-method details and the verification picture are removed and the account archived'),
    VendorApplication: L(ACTION.SCRUB, 'identity details, address and document pictures are removed; the decision stays'),
    Message: L(ACTION.SCRUB, 'the person\'s messages outside a trade are blanked; trade chat stays as evidence of that trade'),
    DirectMessage: L(ACTION.SCRUB, 'the person\'s sent messages are blanked'),
    GroupMessage: L(ACTION.SCRUB, 'the person\'s group messages are blanked'),
    TicketMessage: L(ACTION.SCRUB, 'the person\'s messages in a ticket are blanked'),
    Review: L(ACTION.SCRUB, 'the written comment is removed, the thumb stays'),
    BusinessReview: L(ACTION.SCRUB, 'the written comment is removed, the rating stays'),
    Story: L(ACTION.SCRUB, 'stories are expired and their caption removed'),
    BusinessProfile: L(ACTION.SCRUB, 'a business the person owns is paused; its record stays for its customers and for KYB'),
    BusinessEmployee: L(ACTION.SCRUB, 'staff PIN and private notes removed, status set to terminated; pay history stays'),
    RestaurantWaitlistEntry: L(ACTION.SCRUB, 'the name and phone given to a restaurant are removed'),
    TableBooking: L(ACTION.SCRUB, 'the guest name, phone and note given to a restaurant are removed'),

    // ── Money and obligations: kept untouched ────────────────────────────────
    Trade: L(ACTION.RETAIN_FINANCIAL, FIN),
    TradeQueue: L(ACTION.RETAIN_FINANCIAL, FIN),
    Withdrawal: L(ACTION.RETAIN_FINANCIAL, FIN),
    TransactionHistory: L(ACTION.RETAIN_FINANCIAL, FIN),
    PeerTransfer: L(ACTION.RETAIN_FINANCIAL, FIN),
    PaymentRequest: L(ACTION.RETAIN_FINANCIAL, FIN),
    SmartEscrow: L(ACTION.RETAIN_FINANCIAL, FIN),
    EscrowDispute: L(ACTION.RETAIN_FINANCIAL, FIN),
    BusinessOrder: L(ACTION.RETAIN_FINANCIAL, FIN),
    BusinessInvoice: L(ACTION.RETAIN_FINANCIAL, FIN),
    Reservation: L(ACTION.RETAIN_FINANCIAL, FIN),
    TransitBooking: L(ACTION.RETAIN_FINANCIAL, FIN),
    DineInTab: L(ACTION.RETAIN_FINANCIAL, FIN),
    DineInTabItem: L(ACTION.RETAIN_FINANCIAL, FIN),
    DineInTabGuest: L(ACTION.RETAIN_FINANCIAL, FIN),
    SharedBill: L(ACTION.RETAIN_FINANCIAL, FIN),
    SharedBillShare: L(ACTION.RETAIN_FINANCIAL, FIN),
    SusuMember: L(ACTION.RETAIN_FINANCIAL, FIN),
    SusuCycle: L(ACTION.RETAIN_FINANCIAL, FIN),
    SusuContribution: L(ACTION.RETAIN_FINANCIAL, FIN),
    SusuInvite: L(ACTION.RETAIN_FINANCIAL, FIN),
    LiabilityAcceptance: L(ACTION.RETAIN_FINANCIAL, FIN),
    VoucherSlashLog: L(ACTION.RETAIN_FINANCIAL, FIN),
    VouchRecord: L(ACTION.RETAIN_FINANCIAL, FIN),
    SavingsGoal: L(ACTION.RETAIN_FINANCIAL, FIN),
    SavingsDeposit: L(ACTION.RETAIN_FINANCIAL, FIN),
    Vault: L(ACTION.RETAIN_FINANCIAL, FIN),
    VaultDeposit: L(ACTION.RETAIN_FINANCIAL, FIN),
    SharedVaultMember: L(ACTION.RETAIN_FINANCIAL, FIN),
    WalletAddress: L(ACTION.RETAIN_FINANCIAL, 'the on-chain deposit address registry; needed to reconcile any later deposit'),
    OnchainSweep: L(ACTION.RETAIN_FINANCIAL, FIN),
    CurrencyWallet: L(ACTION.RETAIN_FINANCIAL, FIN),
    CurrencyConversion: L(ACTION.RETAIN_FINANCIAL, FIN),
    AzmRewardLog: L(ACTION.RETAIN_FINANCIAL, FIN),
    AzmSpendLog: L(ACTION.RETAIN_FINANCIAL, FIN),
    AzmGift: L(ACTION.RETAIN_FINANCIAL, FIN),
    AzmConversionLog: L(ACTION.RETAIN_FINANCIAL, FIN),
    AzmStake: L(ACTION.RETAIN_FINANCIAL, FIN),
    AzmAuctionBid: L(ACTION.RETAIN_FINANCIAL, FIN),
    OrderBookOrder: L(ACTION.RETAIN_FINANCIAL, FIN),
    OrderBookTrade: L(ACTION.RETAIN_FINANCIAL, FIN),
    PayrollRecord: L(ACTION.RETAIN_FINANCIAL, FIN),
    CrossBorderFxSnapshot: L(ACTION.RETAIN_FINANCIAL, FIN),
    CrossBorderSusuConfig: L(ACTION.RETAIN_FINANCIAL, FIN),
    FraudAssessment: L(ACTION.RETAIN_FINANCIAL, 'fraud and AML records; kept as the law requires'),
    CreditScoreSnapshot: L(ACTION.RETAIN_FINANCIAL, FIN),
    CustomerTrustScore: L(ACTION.RETAIN_FINANCIAL, FIN),
    SmartRoute: L(ACTION.RETAIN_FINANCIAL, 'payment rules; the account holds no money and cannot sign in, so none can run'),
    SmartRouteRun: L(ACTION.RETAIN_FINANCIAL, FIN),
    RoundUpSettings: L(ACTION.RETAIN_FINANCIAL, 'a payment rule; see SmartRoute'),
    FinancialOperation: L(ACTION.RETAIN_FINANCIAL, FIN),
    CustodyAccount: L(ACTION.RETAIN_FINANCIAL, FIN),
    CustodyExecution: L(ACTION.RETAIN_FINANCIAL, FIN),
    ModelBSettlement: L(ACTION.RETAIN_FINANCIAL, FIN),
    JournalEntry: L(ACTION.RETAIN_FINANCIAL, FIN),
    LedgerAccount: L(ACTION.RETAIN_FINANCIAL, FIN),
    LedgerTransaction: L(ACTION.RETAIN_FINANCIAL, FIN),
    RestrictedObligation: L(ACTION.RETAIN_FINANCIAL, FIN),
    StoreRewardGrant: L(ACTION.RETAIN_FINANCIAL, 'a discount entitlement and its redemption record'),
    StoreRewardEvent: L(ACTION.RETAIN_FINANCIAL, 'the history of a discount entitlement'),
    ActionStepUpGrant: L(ACTION.RETAIN_FINANCIAL, 'a single-use security grant, hashed; expires on its own'),
    TransitSeatHold: L(ACTION.RETAIN_FINANCIAL, FIN),
    TransitSeatHoldTally: L(ACTION.RETAIN_FINANCIAL, FIN),
    StoreRewardPreference: L(ACTION.ERASE, 'rewards draw preferences'),

    // ── Shared with other people or businesses: kept ─────────────────────────
    Friendship: L(ACTION.RETAIN_SHARED, SHARED),
    Conversation: L(ACTION.RETAIN_SHARED, SHARED),
    BusinessConversation: L(ACTION.RETAIN_SHARED, SHARED),
    Ticket: L(ACTION.RETAIN_SHARED, SHARED),
    CallLog: L(ACTION.RETAIN_SHARED, SHARED),
    GroupChat: L(ACTION.RETAIN_SHARED, SHARED),
    GroupMember: L(ACTION.RETAIN_SHARED, SHARED),
    GroupJoinRequest: L(ACTION.RETAIN_SHARED, SHARED),
    BusinessGroup: L(ACTION.RETAIN_SHARED, SHARED),
    Badge: L(ACTION.RETAIN_SHARED, 'a badge definition; the person is one of the people who earned it'),
    LeaderboardRecord: L(ACTION.RETAIN_SHARED, SHARED),
    AdInteraction: L(ACTION.RETAIN_SHARED, SHARED),
    VendorAchievement: L(ACTION.RETAIN_SHARED, SHARED),
    LoyaltyCard: L(ACTION.RETAIN_SHARED, SHARED),
    Shift: L(ACTION.RETAIN_SHARED, SHARED),
    ShiftSwap: L(ACTION.RETAIN_SHARED, SHARED),
    TimeOffRequest: L(ACTION.RETAIN_SHARED, SHARED),
    EmployeeFeedback: L(ACTION.RETAIN_SHARED, SHARED),
    HotelHousekeepingTask: L(ACTION.RETAIN_SHARED, SHARED),
    DriverAssignment: L(ACTION.RETAIN_SHARED, SHARED),
    BusinessCollaborator: L(ACTION.RETAIN_SHARED, SHARED),
    BusinessVerificationDocument: L(ACTION.RETAIN_SHARED, 'a business\'s verification file; the person appears only as the reviewer'),

    // ── Staff and audit: kept ────────────────────────────────────────────────
    DisputeResolution: L(ACTION.RETAIN_ADMIN, 'a staff decision record'),
    AdminApprovalRequest: L(ACTION.RETAIN_ADMIN, 'a staff approval record'),
    AdminWarRoomAlert: L(ACTION.RETAIN_ADMIN, 'a staff alert record'),
    AdminRoleAssignment: L(ACTION.RETAIN_ADMIN, 'staff roles; staff accounts are blocked from this route'),
    LiabilityContractVersion: L(ACTION.RETAIN_ADMIN, 'a published contract version'),
    GovernanceProposal: L(ACTION.RETAIN_ADMIN, 'a governance record'),
    GovernanceVote: L(ACTION.RETAIN_ADMIN, 'a governance record'),
    AccountDeletionRequest: L(ACTION.RETAIN_ADMIN, 'the deletion request itself: reference, dates and counts, no personal data'),
});

// Tables whose rows no statement may delete or change.
const PROTECTED_MODELS = Object.freeze(
    Object.entries(CLASSIFICATION)
        .filter(([, v]) => v.action === ACTION.RETAIN_FINANCIAL || v.action === ACTION.RETAIN_ADMIN)
        .map(([name]) => name[0].toLowerCase() + name.slice(1)),
);

const del = (id, model, where) => ({ id, kind: 'DELETE', model, where });
const upd = (id, model, where, data) => ({ id, kind: 'UPDATE', model, where, data });
const byUser = (col) => (u) => ({ [col]: u });

// The statements, in the order they run. `where` is a function of the user id.
const STATEMENTS = Object.freeze([
    // ── deleted ──
    del('refreshToken', 'refreshToken', byUser('userId')),
    del('webAuthnCredential', 'webAuthnCredential', byUser('userId')),
    del('totpStepClaim', 'totpStepClaim', byUser('userId')),
    del('contact.owner', 'contact', byUser('userId')),
    del('contact.saved', 'contact', byUser('savedUserId')),
    del('notification', 'notification', byUser('userId')),
    del('customerAddress', 'customerAddress', byUser('userId')),
    del('e2eeDevice', 'e2eeDevice', byUser('userId')),
    del('e2eeOneTimePreKey', 'e2eeOneTimePreKey', byUser('userId')),
    del('presenceChallenge', 'presenceChallenge', byUser('userId')),
    del('presenceSession', 'presenceSession', byUser('userId')),
    del('presencePreference', 'presencePreference', byUser('userId')),
    del('presenceEvent', 'presenceEvent', byUser('userId')),
    del('chatPreference', 'chatPreference', byUser('userId')),
    del('changelogView', 'changelogView', byUser('userId')),
    del('rateAlert', 'rateAlert', byUser('userId')),
    del('savedMomoAccount', 'savedMomoAccount', byUser('userId')),
    del('savedServiceAccount', 'savedServiceAccount', byUser('userId')),
    del('savedBankBeneficiary', 'savedBankBeneficiary', byUser('userId')),
    del('savedWallet', 'savedWallet', byUser('userId')),
    del('payoutDestination', 'payoutDestination', byUser('userId')),
    del('accountFeedback', 'accountFeedback', byUser('userId')),
    del('earlyAccessSignup', 'earlyAccessSignup', byUser('userId')),
    del('storeRewardPreference', 'storeRewardPreference', byUser('userId')),
    del('storyView', 'storyView', byUser('viewerId')),
    del('storyReaction', 'storyReaction', byUser('userId')),
    del('storyHighlight', 'storyHighlight', byUser('userId')),
    del('storyCloseFriend.owner', 'storyCloseFriend', byUser('userId')),
    del('storyCloseFriend.member', 'storyCloseFriend', byUser('friendId')),
    del('businessFollower', 'businessFollower', byUser('customerId')),
    del('businessBookmark', 'businessBookmark', byUser('customerId')),
    del('businessRecommendationFeedback', 'businessRecommendationFeedback', byUser('userId')),

    // ── blanked ──
    upd('ad', 'ad', byUser('vendorId'), (now) => ({ status: 'ARCHIVED', archivedAt: now, terms: null, isBoosted: false })),
    upd('tradeAccount', 'tradeAccount', byUser('userId'), (now) => ({ accountDetails: {}, verificationScreenshot: '', archivedAt: now, archiveReason: 'ACCOUNT_DELETED' })),
    upd('vendorApplication', 'vendorApplication', byUser('userId'), () => ({
        legalName: GONE, dateOfBirth: '', addressStreet: '', addressCity: '', addressRegion: '', addressPostal: null,
        idImageFront: null, idImageBack: null, selfieWithId: null, proofOfAddress: null,
        sourceOfFundsOther: null, previousPlatforms: null, adminNotes: null,
    })),
    upd('message', 'message', (u) => ({ senderId: u, tradeId: null }), (now) => ({ content: '', mediaUrl: null, editedContent: null, replyToText: null, deletedAt: now })),
    upd('directMessage', 'directMessage', byUser('senderId'), (now) => ({ content: '', mediaUrl: null, editedContent: null, replyToText: null, deletedAt: now })),
    upd('groupMessage', 'groupMessage', byUser('senderId'), (now) => ({ content: null, mediaUrl: null, editedContent: null, replyToText: null, deletedAt: now })),
    upd('ticketMessage', 'ticketMessage', byUser('senderId'), (now) => ({ content: null, mediaUrl: null, editedContent: null, replyToText: null, deletedAt: now })),
    upd('review', 'review', byUser('reviewerId'), () => ({ comment: null })),
    upd('businessReview', 'businessReview', byUser('reviewerId'), () => ({ comment: null })),
    upd('story', 'story', byUser('userId'), (now) => ({ expiresAt: now, caption: null })),
    upd('businessProfile', 'businessProfile', byUser('userId'), () => ({ isPausedByOwner: true })),
    upd('businessEmployee', 'businessEmployee', byUser('userId'), () => ({ pinCode: null, notes: null, status: 'TERMINATED' })),
    upd('restaurantWaitlistEntry', 'restaurantWaitlistEntry', byUser('customerId'), () => ({ partyName: GONE, phone: '' })),
    upd('tableBooking', 'tableBooking', byUser('customerId'), () => ({ guestName: GONE, phone: '', note: null })),
]);

/**
 * The one rewrite of the User row. `ref` is the request's opaque erasureRef.
 * Kept on purpose: id, role, kycStatus (a status, not a document), referredByCode,
 * moolrePaymentId, tatumPolygonAddress and the balances (all zero, checked first).
 */
function userStatement(ref, now) {
    return {
        username: `deleted_${ref}`,
        email: `${ref}@azaman.deleted`,
        // Not a password hash of anything: bcrypt cannot match it, and a person
        // has no way to learn it.
        password: `!erased:${crypto.randomBytes(24).toString('hex')}`,
        isDeleted: true,
        tokenVersion: { increment: 1 },
        googleId: null, appleId: null, influencerCode: null,
        twoFactorSecret: null, isTwoFactorEnabled: false, pinHash: null,
        failedLoginAttempts: 0, lockedUntil: null, fcmToken: null,
        profilePictureUrl: null, displayName: null, bio: null,
        phoneNumber: null, phoneVerified: false, phoneHash: null, country: null,
        legalName: null, idType: null, idNumber: null, idImageFront: null, idImageBack: null,
        paymentDetails: JSON_NULL, customShortcuts: JSON_NULL, settingsPreferences: JSON_NULL, notificationPrefs: JSON_NULL,
        selectedTheme: null,
        azamanId: null, discoverable: false,
        lastLoginAt: null, lastSeenAt: null, isOnline: false, loginStreak: 0,
        howHeard: null, howHeardDetail: null, onboardingInterests: JSON_NULL,
        referredByUserId: null, referralAppliedAt: null,
        proofOfResidencyUrl: null, proofOfResidencyRejectionReason: null,
    };
}

function assertPlanSafe(statements = STATEMENTS) {
    for (const s of statements) {
        if (PROTECTED_MODELS.includes(s.model)) throw new Error(`erasure plan: ${s.id} targets a protected model (${s.model})`);
        const cls = CLASSIFICATION[s.model[0].toUpperCase() + s.model.slice(1)];
        if (!cls) throw new Error(`erasure plan: ${s.id} targets an unclassified model (${s.model})`);
        if (s.kind === 'DELETE' && cls.action !== ACTION.ERASE) throw new Error(`erasure plan: ${s.id} deletes rows of a ${cls.action} model`);
        if (s.kind === 'UPDATE' && cls.action !== ACTION.SCRUB) throw new Error(`erasure plan: ${s.id} updates rows of a ${cls.action} model`);
    }
}
assertPlanSafe();

module.exports = { ACTION, CLASSIFICATION, PROTECTED_MODELS, STATEMENTS, GONE, JSON_NULL, userStatement, assertPlanSafe };
