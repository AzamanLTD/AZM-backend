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
//      One narrow exception, RETAIN_SCRUB: a money row that ALSO carries free text
//      or payment details that finance does not need (a delivery address, a note,
//      a bank number, a proof picture). Such a row stays, with its amounts, ids,
//      statuses and times untouched, and only the columns named in its
//      classification are blanked. A column that could be a figure is refused.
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
    RETAIN_SCRUB: 'RETAIN_SCRUB',         // money row kept; only its named free-text / payment-detail columns are blanked
    RETAIN_SHARED: 'RETAIN_SHARED',       // shared with other people: kept, now linked to an anonymous account
    RETAIN_ADMIN: 'RETAIN_ADMIN',         // staff or audit record: kept
});

const L = (action, why) => ({ action, why });
// A retained money row with named personal columns to blank; nothing else may be written.
const LS = (columns, why) => ({ action: ACTION.RETAIN_SCRUB, why, columns: Object.freeze([...columns]) });
// Never allowed in a RETAIN_SCRUB column list: anything that looks like a figure, a state, a key or a time.
const FIGURE_LIKE = /(amount|fee|price|rate|total|balance|status|hash|quantity|At$|Id$)/i;
const FIN = 'a money, ledger or obligation record; kept as the law requires, keyed to the user id, which identifies nobody after erasure';
const SHARED = 'also belongs to another person or a business; kept, and now points at an anonymous account';

// Every model with a relation to User, and every model with a plain user id
// column, with the decision and the reason. test: accountDeletion.plan.test.js
const CLASSIFICATION = Object.freeze({
    // ── Personal and private: deleted ────────────────────────────────────────
    RefreshToken: L(ACTION.ERASE, 'sign-in sessions'),
    PastUsername: L(ACTION.ERASE, 'the usernames the account had before'),
    AccountEvent: L(ACTION.ERASE, 'what was done with the account in the last 30 days, and from where'),
    WebAuthnCredential: L(ACTION.ERASE, 'passkeys'),
    TotpStepClaim: L(ACTION.ERASE, 'spent authenticator codes of this person'),
    AuthenticatorBackupCodes: L(ACTION.ERASE, 'digests of this person\'s backup codes'),
    TrustedDevice: L(ACTION.ERASE, 'phones that may sign in with the PIN'),
    DirectDeviceDelivery: L(ACTION.ERASE, 'receipts for texts saved on this person’s devices'),
    PasswordReset: L(ACTION.ERASE, 'digests of this person\'s password and PIN resets'),
    Contact: L(ACTION.ERASE, 'the person\'s address book, and entries other people saved of them'),
    ShopReceivingAccount: L(ACTION.ERASE, 'owner receiving instructions'),
    ShopReceivingAccountVersion: L(ACTION.RETAIN_SHARED, 'where customers were told to pay, kept sealed as part of the record of what they paid'),
    ShopReceipt: LS(['payload','image'], 'private payment evidence and notes'),
    OutsidePayment: LS(['refundReference'], 'what the business wrote about money it sent back; the figures and dates stay for both sides'),
    OutsidePaymentAttempt: LS(['details','note'], 'what the customer sent as proof, and what the business wrote back'),
    OutsidePaymentPicture: LS(['image'], 'pictures sent as proof of a payment'),
    OutsidePaymentRefund: LS(['reference'], 'what the business wrote about one sending of money back; the figures and dates stay for both sides'),
    ShopPaymentActivity: L(ACTION.RETAIN_SHARED, SHARED),
    ShopOrderQuote: L(ACTION.RETAIN_SHARED, SHARED),
    ShopOrderStep: L(ACTION.RETAIN_SHARED, SHARED),
    ShopOrderProblem: LS(['note', 'answerNote'], 'what the person and the shop wrote is blanked; what was asked, answered and agreed stays with the order'),
    ShopReceiptGrant: L(ACTION.ERASE, 'delegated review access'),
    ShoppingCode: L(ACTION.ERASE, 'digests of the code this person last showed at a till'),
    CartOffer: L(ACTION.ERASE, 'remove the customer’s private basket requests and prices. The order remains in the books. Offers made as staff belong to the business.'),
    TillBasket: L(ACTION.ERASE, 'baskets a till rang up with this person beside them; the sale is an order of its own'),
    TillReceipt: L(ACTION.SCRUB, 'the person is taken off the receipts they kept; the shop\'s sale stays, and never named them'),
    RideSearchHistory: L(ACTION.ERASE, 'recent Ride searches'),
    ExternalReceivingMethod: L(ACTION.ERASE, 'private bank or mobile money details'),
    ExternalPayment: LS(['payload'], 'remove personal descriptions, sender and reference, keeping the encrypted figures in the events'),
    ExternalPaymentEvent: LS(['receipt'], 'remove private proof pictures for both sides of a closed account'),
    Notification: L(ACTION.ERASE, 'the person\'s inbox'),
    CustomerAddress: L(ACTION.ERASE, 'saved delivery addresses'),
    FriendEncryptionConsent: L(ACTION.ERASE, 'device approvals for private friendships'),
    E2eeDevice: L(ACTION.ERASE, 'chat encryption device keys'),
    E2eeOneTimePreKey: L(ACTION.ERASE, 'chat encryption one-time keys'),
    PresenceChallenge: L(ACTION.ERASE, 'presence check data'),
    PresenceSession: L(ACTION.ERASE, 'presence check data'),
    PresencePreference: L(ACTION.ERASE, 'presence check settings'),
    PresenceEvent: L(ACTION.ERASE, 'presence check history'),
    ChatPreference: L(ACTION.ERASE, 'chat settings'),
    MessageStar: L(ACTION.ERASE, 'messages the person starred for themselves'),
    SupportConversation: L(ACTION.ERASE, 'what the person wrote to Azaman support, with every answer and note in it'),
    SupportAgent: L(ACTION.ERASE, 'the person\'s right to answer support'),
    SupportShift: L(ACTION.ERASE, 'the person\'s support shifts'),
    UserBlock: L(ACTION.ERASE, 'who the person blocked, and other people\'s blocks of them'),
    PrivacyChoice: L(ACTION.ERASE, 'who may see and reach the person'),
    ItemInterest: L(ACTION.ERASE, 'what the person looked at, saved and hid in Shop and Eat'),
    BrowseSession: L(ACTION.ERASE, 'the feeds the person had open'),
    ItemSignalBatch: L(ACTION.ERASE, 'which batches of the above were already counted'),
    AzamanTeamRole: L(ACTION.ERASE, 'what the person did on the Azaman team; the audit log keeps who gave the role'),
    GroupReadCursor: L(ACTION.ERASE, 'how far the person has read each group chat'),
    ChangelogView: L(ACTION.ERASE, 'what the person has read'),
    RateAlert: L(ACTION.ERASE, 'rate alerts'),
    SavedMomoAccount: L(ACTION.ERASE, 'saved mobile money numbers'),
    SavedServiceAccount: L(ACTION.ERASE, 'saved bill accounts'),
    SavedBankBeneficiary: L(ACTION.ERASE, 'saved bank accounts'),
    SavedWallet: L(ACTION.ERASE, 'saved wallet addresses'),
    PayoutDestination: L(ACTION.ERASE, 'saved payout destinations'),
    AccountFeedback: L(ACTION.ERASE, 'the reason the person gave for leaving'),
    EarlyAccessSignup: L(ACTION.ERASE, 'waitlist sign-ups'),
    StayEventLike: L(ACTION.ERASE, 'private event likes'),
    StayEventRsvp: L(ACTION.ERASE, 'event responses'),
    StoryView: L(ACTION.ERASE, 'stories the person viewed'),
    StoryReaction: L(ACTION.ERASE, 'story reactions'),
    StoryHighlight: L(ACTION.ERASE, 'story highlights'),
    StoryCloseFriend: L(ACTION.ERASE, 'close-friends lists, both directions'),
    BusinessFollower: L(ACTION.ERASE, 'businesses the person follows'),
    BusinessBookmark: L(ACTION.ERASE, 'saved businesses'),
    SavedProduct: L(ACTION.ERASE, 'saved products'),
    BusinessRecommendationFeedback: L(ACTION.ERASE, 'recommendation feedback'),

    // ── Shared rows: the person's words, files and identity details are blanked ──
    User: L(ACTION.SCRUB, 'rewritten in place by userStatement; never deleted'),
    Ad: L(ACTION.SCRUB, 'exchange ads are archived and their free text removed; trades that used them are untouched'),
    TradeAccount: L(ACTION.SCRUB, 'payment-method details and the verification picture are removed and the account archived'),
    VendorApplication: L(ACTION.SCRUB, 'identity details, address and document pictures are removed; the decision stays'),
    Message: L(ACTION.SCRUB, 'the person\'s messages are blanked, trade chat included: free text can hold names and numbers, and the trade record itself keeps what finance and disputes need'),
    DirectMessage: L(ACTION.SCRUB, 'the person\'s sent messages are blanked'),
    GroupMessage: L(ACTION.SCRUB, 'the person\'s group messages are blanked'),
    BusinessTeamMessage: L(ACTION.SCRUB, 'the person\'s private messages to colleagues are blanked'),
    TicketMessage: L(ACTION.SCRUB, 'the person\'s messages in a ticket are blanked'),
    Review: L(ACTION.SCRUB, 'the written comment is removed, the thumb stays'),
    BusinessReview: L(ACTION.SCRUB, 'the written comment is removed, the rating stays'),
    ContentReport: L(ACTION.SCRUB, 'the report and its decision stay; the person is taken off it, with their own words or the copy of what they posted'),
    ContentHide: L(ACTION.SCRUB, 'that something was hidden, when and why stays; the person and the copy of their words are taken off it'),
    FuelRequest: L(ACTION.ERASE, 'erase temporary requests where the member drove or acknowledged'),
    FuelBoardEntry: L(ACTION.SCRUB, 'what a station said it has stays; the person who said it is taken off it'),
    Story: L(ACTION.SCRUB, 'stories are expired and their caption removed'),
    BusinessProfile: L(ACTION.SCRUB, 'a business the person owns is paused; its record stays for its customers and for KYB'),
    BusinessEmployee: L(ACTION.SCRUB, 'staff PIN and private notes removed, status set to terminated; pay history stays'),
    RestaurantWaitlistEntry: L(ACTION.SCRUB, 'the name and phone given to a restaurant are removed'),
    TableBooking: L(ACTION.SCRUB, 'the guest name, phone and note given to a restaurant are removed'),

    // ── Money and obligations: kept untouched ────────────────────────────────
    Trade: LS(['vendorPaymentDetails', 'buyerPaymentDetails', 'proofUrl', 'senderFiatName'], 'bank or mobile money details, the buyer proof picture and a payer name are blanked; the trade, its amounts, status, times and ids stay. The proof picture is a payment screenshot that can show a bank name and number, so blanking it is deliberate. A trade in dispute blocks the erasure, so a decided dispute has already used it; a later compliance request is answered from the amounts, status, times and ids that stay. Compliance should confirm this retention choice.'),
    TradeQueue: L(ACTION.RETAIN_FINANCIAL, FIN),
    Withdrawal: L(ACTION.RETAIN_FINANCIAL, FIN),
    TransactionHistory: L(ACTION.RETAIN_FINANCIAL, FIN),
    PeerTransfer: LS(['reference'], 'the free-text note on a transfer is blanked; the transfer, its amounts, status and times stay'),
    PaymentRequest: L(ACTION.RETAIN_FINANCIAL, FIN),
    SmartEscrow: L(ACTION.RETAIN_FINANCIAL, FIN),
    EscrowDispute: L(ACTION.RETAIN_FINANCIAL, FIN),
    BusinessOrder: LS(['deliveryAddress', 'customerNotes', 'deliveryNotes', 'cancelNote'], 'the delivery address and notes are blanked; the order, its amounts, status and times stay'),
    BusinessInvoice: L(ACTION.RETAIN_FINANCIAL, FIN),
    Reservation: LS(['customerNotes'], 'the guest note is blanked; the booking, its amounts, status and times stay'),
    TransitBooking: LS(['pickupAddress', 'dropoffAddress', 'customerNote'], 'pickup and drop-off text and the note are blanked; the booking, its amounts, status and times stay'),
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

    SharedVault: L(ACTION.RETAIN_FINANCIAL, FIN),
    SharedBillPayment: L(ACTION.RETAIN_FINANCIAL, FIN),
    SharedBillPayRequest: L(ACTION.RETAIN_FINANCIAL, FIN),
    ConversationMoneyTicket: L(ACTION.RETAIN_FINANCIAL, FIN),
    BusinessPayoutRequest: L(ACTION.RETAIN_FINANCIAL, FIN),
    SusuGroup: L(ACTION.RETAIN_FINANCIAL, FIN),
    UnresolvedInboundFund: L(ACTION.RETAIN_FINANCIAL, 'money that arrived for a closed account and is waiting for a refund decision'),

    // ── Money rows with personal text: kept, the text is blanked ─────────────
    OrderTracking: LS(['deliveryAddress'], 'the delivery address on a tracking record is blanked; the tracking and its times stay'),
    VehiclePaper: L(ACTION.RETAIN_SHARED, 'the end dates and sealed photos of a vehicle\'s papers belong to the business that runs it'),
    BusinessExpenseNote: L(ACTION.RETAIN_SHARED, 'who wrote an expense and the sealed photo of its paper belong to the books of the business'),
    ParcelRequest: L(ACTION.ERASE, 'pre-intake requests and recipient contact details, separate from waybills'),
    CargoParcel: L(ACTION.RETAIN_SHARED, 'a parcel and its waybill are the carrier\'s record of the journey, shared by sender and receiver'),
    CargoParcelEvent: LS(['actor'], 'the steps a parcel took stay with the parcel and the actor name is replaced by the opaque reference'),
    VehicleRepairReceipt: L(ACTION.RETAIN_SHARED, 'the sealed workshop receipt belongs to the business service record'),
    VehicleRepairReceiptCorrection: LS(['actor'], 'the receipt correction and its reason stay with the service record and the actor name is replaced by the opaque reference'),
    VehicleRepairEvent: LS(['actor'], 'the service history stays with the fleet and the actor name is replaced by the opaque reference'),
    AuditLog: LS(['actorName', 'ipAddress'], 'the audit trail stays; the name and network address of the person who acted are replaced by the opaque reference'),

    // ── Shared with other people or businesses: kept ─────────────────────────
    Friendship: L(ACTION.RETAIN_SHARED, SHARED),
    Conversation: L(ACTION.RETAIN_SHARED, SHARED),
    SupportMessage: L(ACTION.RETAIN_SHARED, 'answers the person gave others as Azaman support; what they wrote themselves goes with their own conversations'),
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
    FloorHandover: L(ACTION.RETAIN_SHARED, 'the business and the other worker share the table assignment history; the closed account becomes anonymous'),
    DutyHandover: L(ACTION.RETAIN_SHARED, 'the business and the other worker share room and stock assignments; the latest accepted transfer still determines responsibility'),
    TimeOffRequest: L(ACTION.RETAIN_SHARED, SHARED),
    EmployeeFeedback: L(ACTION.RETAIN_SHARED, SHARED),
    HotelHousekeepingTask: L(ACTION.RETAIN_SHARED, SHARED),
    DriverAssignment: L(ACTION.RETAIN_SHARED, SHARED),
    BusinessCollaborator: L(ACTION.RETAIN_SHARED, SHARED),
    StockTransfer: L(ACTION.RETAIN_SHARED, SHARED),
    StockTransferAction: L(ACTION.RETAIN_SHARED, SHARED),
    SupplierStatementEntry: L(ACTION.RETAIN_SHARED, SHARED),
    PurchaseOrder: L(ACTION.RETAIN_SHARED, SHARED),
    StockCount: L(ACTION.RETAIN_SHARED, SHARED),
    DineInTabLineSplit: L(ACTION.RETAIN_SHARED, SHARED),
    KitchenOrder: L(ACTION.RETAIN_SHARED, SHARED),
    KitchenControl: L(ACTION.RETAIN_SHARED, SHARED),
    PresenceBeacon: L(ACTION.RETAIN_SHARED, SHARED),
    DevicePairing: L(ACTION.RETAIN_SHARED, 'a business device pairing; the account cannot sign in, so it grants nothing'),
    BusinessRole: L(ACTION.RETAIN_SHARED, SHARED),
    EmployeeRoleAssignment: L(ACTION.RETAIN_SHARED, SHARED),
    BusinessVerificationDocument: L(ACTION.RETAIN_SHARED, 'a business\'s verification file; the person appears only as the reviewer'),

    // ── Staff and audit: kept ──────────────────────────────────────────────
    AdminSettingsAuditLog: L(ACTION.RETAIN_ADMIN, 'a staff action record; staff accounts are blocked from this route'),
    ColdStorageLog: L(ACTION.RETAIN_ADMIN, 'a staff action record'),
    CorporatePurchaseLog: L(ACTION.RETAIN_ADMIN, 'a staff action record'),
    ProfitWithdrawalLog: L(ACTION.RETAIN_ADMIN, 'a staff action record'),
    AdminMoneySettingRevision: L(ACTION.RETAIN_ADMIN, 'a staff action record'),
    AccessChangeLog: L(ACTION.RETAIN_ADMIN, 'a staff access-change record'),
    StoreRewardLimits: L(ACTION.RETAIN_ADMIN, 'a staff setting; the person appears only as the last editor'),
    StoreRewardDraw: L(ACTION.RETAIN_ADMIN, 'a staff-triggered draw record'),
    OrderExpirySetting: L(ACTION.RETAIN_ADMIN, 'an order expiry policy with only the last editor recorded for accountability'),
    LaunchEditionSetting: L(ACTION.RETAIN_ADMIN, 'a staff setting; the person appears only as the last editor'),
    AccountDeletionSetting: L(ACTION.RETAIN_ADMIN, 'the deletion switch; the person appears only as the last editor'),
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

// Models whose rows may never be deleted by any statement (everything but ERASE),
// and the columns a RETAIN_SCRUB model allows to be written.
const SCRUB_COLUMNS = Object.freeze(Object.fromEntries(
    Object.entries(CLASSIFICATION).filter(([, v]) => v.action === ACTION.RETAIN_SCRUB).map(([n, v]) => [n[0].toLowerCase() + n.slice(1), v.columns]),
));

const del = (id, model, where) => ({ id, kind: 'DELETE', model, where });
const upd = (id, model, where, data) => ({ id, kind: 'UPDATE', model, where, data });
// Reaches a row through another the person owns (a tracking record through its order). The ids are
// looked up first, scoped by the user, then the update is scoped to those ids.
const updVia = (id, model, scope, into, data) => ({ id, kind: 'UPDATE', model, where: scope.where, scope: { ...scope, into }, data });
const byUser = (col) => (u) => ({ [col]: u });

// The statements, in the order they run. `where` is a function of the user id.
const STATEMENTS = Object.freeze([
    // ── deleted ──
    del('parcelRequest', 'parcelRequest', byUser('userId')),
    del('refreshToken', 'refreshToken', byUser('userId')),
    del('directDeviceDelivery', 'directDeviceDelivery', byUser('userId')),
    del('accountEvent', 'accountEvent', byUser('userId')),
    del('pastUsername', 'pastUsername', byUser('userId')),
    del('webAuthnCredential', 'webAuthnCredential', byUser('userId')),
    del('totpStepClaim', 'totpStepClaim', byUser('userId')),
    del('authenticatorBackupCodes', 'authenticatorBackupCodes', byUser('userId')),
    del('passwordReset', 'passwordReset', byUser('userId')),
    del('trustedDevice', 'trustedDevice', byUser('userId')),
    del('contact.owner', 'contact', byUser('userId')),
    del('contact.saved', 'contact', byUser('savedUserId')),
    del('shopReceivingAccount', 'shopReceivingAccount', byUser('owner')),
    del('shopReceiptGrant.owner', 'shopReceiptGrant', byUser('owner')),
    del('shopReceiptGrant.holder', 'shopReceiptGrant', byUser('holder')),
    ...['buyer','owner'].map(side => upd('shopReceipt.' + side, 'shopReceipt', byUser(side), () => ({ payload: null, image: null }))),
    ...['payer','owner'].flatMap(side => {
        const payments = { model: 'outsidePayment', where: byUser(side), pick: 'id' };
        return [
            upd('outsidePayment.' + side, 'outsidePayment', byUser(side), () => ({ refundReference: null })),
            updVia('outsidePaymentAttempt.' + side, 'outsidePaymentAttempt', payments, 'paymentId', () => ({ details: null, note: null })),
            updVia('outsidePaymentPicture.' + side, 'outsidePaymentPicture', payments, 'paymentId', () => ({ image: null })),
            updVia('outsidePaymentRefund.' + side, 'outsidePaymentRefund', payments, 'paymentId', () => ({ reference: null })),
        ];
    }),
    del('rideSearchHistory', 'rideSearchHistory', byUser('ownerId')),
    del('externalReceivingMethod', 'externalReceivingMethod', byUser('ownerId')),
    ...['requesterId', 'addresseeId'].flatMap(side => {
        const records = { model: 'externalPayment', where: byUser(side), pick: 'id' };
        return [
            upd('externalPayment.' + side, 'externalPayment', byUser(side), () => ({ payload: null })),
            updVia('externalPaymentEvent.' + side, 'externalPaymentEvent', records, 'recordId', () => ({ receipt: null })),
        ];
    }),
    del('notification', 'notification', byUser('userId')),
    del('customerAddress', 'customerAddress', byUser('userId')),
    ...['requesterId', 'addresseeId'].map(side => {
        const where = byUser(side);
        return {
            ...del('friendEncryptionConsent.' + side, 'friendEncryptionConsent', where),
            scope: { model: 'friendship', where, pick: 'id', into: 'friendshipId' },
        };
    }),
    del('e2eeDevice', 'e2eeDevice', byUser('userId')),
    del('e2eeOneTimePreKey', 'e2eeOneTimePreKey', byUser('userId')),
    del('presenceChallenge', 'presenceChallenge', byUser('userId')),
    del('presenceSession', 'presenceSession', byUser('userId')),
    del('presencePreference', 'presencePreference', byUser('userId')),
    del('presenceEvent', 'presenceEvent', byUser('userId')),
    del('chatPreference', 'chatPreference', byUser('userId')),
    del('messageStar', 'messageStar', byUser('userId')),
    del('supportConversation', 'supportConversation', byUser('userId')), // and its messages, by cascade
    del('supportShift', 'supportShift', byUser('userId')),
    del('supportAgent', 'supportAgent', byUser('userId')),
    del('userBlock.made', 'userBlock', byUser('blockerId')),
    del('userBlock.received', 'userBlock', byUser('blockedId')),
    del('privacyChoice', 'privacyChoice', byUser('userId')),
    del('itemInterest', 'itemInterest', byUser('userId')),
    del('itemSignalBatch', 'itemSignalBatch', byUser('userId')),
    del('browseSession', 'browseSession', byUser('userId')),
    del('azamanTeamRole', 'azamanTeamRole', byUser('userId')),
    del('groupReadCursor', 'groupReadCursor', byUser('userId')),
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
    del('stayEventLike', 'stayEventLike', byUser('userId')),
    del('stayEventRsvp', 'stayEventRsvp', byUser('userId')),
    del('storyReaction', 'storyReaction', byUser('userId')),
    del('storyHighlight', 'storyHighlight', byUser('userId')),
    del('storyCloseFriend.owner', 'storyCloseFriend', byUser('userId')),
    del('storyCloseFriend.member', 'storyCloseFriend', byUser('friendId')),
    del('businessFollower', 'businessFollower', byUser('customerId')),
    del('businessBookmark', 'businessBookmark', byUser('customerId')),
    del('savedProduct', 'savedProduct', byUser('userId')),
    del('shoppingCode', 'shoppingCode', byUser('userId')),
    del('cartOffer', 'cartOffer', byUser('customerId')),
    del('tillBasket', 'tillBasket', byUser('customerId')),
    del('businessRecommendationFeedback', 'businessRecommendationFeedback', byUser('userId')),

    // ── blanked ──
    upd('ad', 'ad', byUser('vendorId'), (now) => ({ status: 'ARCHIVED', archivedAt: now, terms: null, isBoosted: false })),
    upd('tradeAccount', 'tradeAccount', byUser('userId'), (now) => ({ accountDetails: {}, verificationScreenshot: '', archivedAt: now, archiveReason: 'ACCOUNT_DELETED' })),
    upd('vendorApplication', 'vendorApplication', byUser('userId'), () => ({
        legalName: GONE, dateOfBirth: '', addressStreet: '', addressCity: '', addressRegion: '', addressPostal: null,
        idImageFront: null, idImageBack: null, selfieWithId: null, proofOfAddress: null,
        sourceOfFundsOther: null, previousPlatforms: null, adminNotes: null,
    })),
    upd('message', 'message', byUser('senderId'), (now) => ({ content: '', mediaUrl: null, editedContent: null, replyToText: null, deletedAt: now })),
    upd('directMessage', 'directMessage', byUser('senderId'), (now) => ({ content: '', mediaUrl: null, editedContent: null, replyToText: null, deletedAt: now })),
    upd('groupMessage', 'groupMessage', byUser('senderId'), (now) => ({ content: null, mediaUrl: null, editedContent: null, replyToText: null, deletedAt: now })),
    upd('businessTeamMessage', 'businessTeamMessage', byUser('senderId'), () => ({ text: '' })),
    upd('ticketMessage', 'ticketMessage', byUser('senderId'), (now) => ({ content: null, mediaUrl: null, editedContent: null, replyToText: null, deletedAt: now })),
    upd('review', 'review', byUser('reviewerId'), () => ({ comment: null })),
    upd('tillReceipt', 'tillReceipt', byUser('customerId'), () => ({ customerId: null, keptBy: null, keptAt: null })),
    upd('businessReview', 'businessReview', byUser('reviewerId'), () => ({ comment: null })),
    upd('contentReport.made', 'contentReport', byUser('reporterId'), () => ({ reporterId: null, details: null, openKey: null })),
    upd('contentHide.received', 'contentHide', byUser('targetUserId'), () => ({ targetUserId: null, before: JSON_NULL })),
    upd('contentReport.received', 'contentReport', byUser('targetUserId'), () => ({ targetUserId: null, snapshot: JSON_NULL })),
    del('fuelRequests', 'fuelRequest', u => ({ userId: u })),
    del('fuelAcknowledgements', 'fuelRequest', u => ({ acknowledgedBy: u })),
    upd('fuelBoard.said', 'fuelBoardEntry', byUser('saidById'), () => ({ saidById: null })),
    upd('fuelBoard.priced', 'fuelBoardEntry', byUser('pricedById'), () => ({ pricedById: null })),
    upd('story', 'story', byUser('userId'), (now) => ({ expiresAt: now, caption: null })),
    upd('businessProfile', 'businessProfile', byUser('userId'), () => ({ isPausedByOwner: true })),
    upd('businessEmployee', 'businessEmployee', byUser('userId'), () => ({ pinCode: null, notes: null, status: 'TERMINATED' })),
    upd('restaurantWaitlistEntry', 'restaurantWaitlistEntry', byUser('customerId'), () => ({ partyName: GONE, phone: '' })),
    upd('tableBooking', 'tableBooking', byUser('customerId'), () => ({ guestName: GONE, phone: '', note: null })),

    // ── retained money rows: only the personal text is blanked ──
    upd('trade.asBuyer', 'trade', byUser('userId'), () => ({ buyerPaymentDetails: JSON_NULL, proofUrl: null, senderFiatName: null })),
    upd('trade.asVendor', 'trade', byUser('vendorId'), () => ({ vendorPaymentDetails: JSON_NULL })),
    upd('businessOrder', 'businessOrder', byUser('customerId'), () => ({ deliveryAddress: JSON_NULL, customerNotes: null, deliveryNotes: null, cancelNote: null })),
    upd('shopOrderProblem', 'shopOrderProblem', byUser('customerId'), () => ({ note: null, answerNote: null })),
    updVia('orderTracking', 'orderTracking', { model: 'businessOrder', where: byUser('customerId'), pick: 'id' }, 'orderId', () => ({ deliveryAddress: null })),
    upd('transitBooking', 'transitBooking', byUser('customerId'), () => ({ pickupAddress: '', dropoffAddress: '', customerNote: null })),
    upd('reservation', 'reservation', byUser('customerId'), () => ({ customerNotes: null })),
    upd('peerTransfer.sent', 'peerTransfer', byUser('senderId'), () => ({ reference: null })),
    upd('peerTransfer.received', 'peerTransfer', byUser('receiverId'), () => ({ reference: null })),
    // The audit trail stays; who acted is replaced by the opaque reference.
    upd('vehicleRepairEvent', 'vehicleRepairEvent', byUser('actorId'), (now, ctx) => ({ actor: ctx.ref })),
    upd('cargoParcelEvent', 'cargoParcelEvent', byUser('actorId'), (now, ctx) => ({ actor: ctx.ref })),
    upd('vehicleRepairReceiptCorrection', 'vehicleRepairReceiptCorrection', byUser('correctedBy'), (now, ctx) => ({ actor: ctx.ref })),
    upd('auditLog', 'auditLog', byUser('actorId'), (now, ctx) => ({ actorName: ctx.ref, ipAddress: null })),
]);

/** The filter for a statement: direct, or through the rows the person owns. */
async function resolveWhere(db, statement, userId) {
    if (!statement.scope) return statement.where(userId);
    const { model, where, pick, into } = statement.scope;
    const rows = await db[model].findMany({ where: where(userId), select: { [pick]: true } });
    return { [into]: { in: rows.map((r) => r[pick]) } };
}

/**
 * The one rewrite of the User row. `ref` is the request's opaque erasureRef.
 * Kept on purpose: id, role, kycStatus (a status, not a document), referredByCode and
 * the money balances (all zero, checked first). Loyalty points and discount credit are
 * set to zero here (forfeited, acknowledged by the person and audited).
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
        failedLoginAttempts: 0, lockedUntil: null, fcmToken: null, fcmSession: null,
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
        // Closes the routes money used to find this account by. WalletAddress rows stay (they are
        // money records); a deposit that still arrives is refused by the guard in
        // services/accountDeletion/lateMoney.js and by the database trigger.
        moolrePaymentId: null, tatumPolygonAddress: null,
        // Loyalty value, not withdrawable: forfeited, with the amounts audited by the caller.
        azmBalance: 0, activeDiscountCredit: 0, ownedCardSkins: [], equippedCardSkin: 'classic',
    };
}

function assertPlanSafe(statements = STATEMENTS) {
    for (const s of statements) {
        if (PROTECTED_MODELS.includes(s.model)) throw new Error(`erasure plan: ${s.id} targets a protected model (${s.model})`);
        const cls = CLASSIFICATION[s.model[0].toUpperCase() + s.model.slice(1)];
        if (!cls) throw new Error(`erasure plan: ${s.id} targets an unclassified model (${s.model})`);
        if (s.kind === 'DELETE' && cls.action !== ACTION.ERASE) throw new Error(`erasure plan: ${s.id} deletes rows of a ${cls.action} model`);
        if (s.kind === 'UPDATE' && cls.action !== ACTION.SCRUB && cls.action !== ACTION.RETAIN_SCRUB) throw new Error(`erasure plan: ${s.id} updates rows of a ${cls.action} model`);
        if (cls.action === ACTION.RETAIN_SCRUB) {
            const written = Object.keys(s.data({ now: 0 }, { ref: 'x' }) || {});
            const allowed = cls.columns || [];
            const outside = written.filter((c) => !allowed.includes(c));
            if (outside.length) throw new Error(`erasure plan: ${s.id} writes column(s) ${outside.join(', ')} that ${s.model} does not allow`);
            const figureLike = allowed.filter((c) => FIGURE_LIKE.test(c));
            if (figureLike.length) throw new Error(`erasure plan: ${s.model} allows figure-like column(s) ${figureLike.join(', ')}`);
        }
    }
}
assertPlanSafe();

module.exports = { ACTION, CLASSIFICATION, PROTECTED_MODELS, SCRUB_COLUMNS, FIGURE_LIKE, STATEMENTS, GONE, JSON_NULL, userStatement, resolveWhere, assertPlanSafe };
