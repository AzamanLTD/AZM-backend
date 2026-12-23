// test-support/accountDeletionFixtures.js
// =============================================================================
// Shared rows for the account-deletion tests. The store is the schema-driven
// in-memory Prisma (storeRewardsPrismaStub), which refuses a column the schema
// does not have, so these tests cannot pass on a made-up column name.
// =============================================================================
'use strict';

const { createStore } = require('./storeRewardsPrismaStub');

const NOW = new Date('2026-12-20T10:00:00.000Z');
const DAY = 24 * 60 * 60 * 1000;

// A person with a full profile, and nothing owed either way.
function person(id, extra = {}) {
    return {
        id, username: `ama${id}`, email: `ama${id}@example.com`, password: '$2a$10$abcdefghijklmnopqrstuuABCDEFGHIJKLMNOPQRSTUVWXYZ01234',
        role: 'USER', banStatus: 'ACTIVE', isDeleted: false, tokenVersion: 3,
        availableBalance: 0, vendorUnallocatedBalance: 0, escrowLockedBalance: 0, disputeEscrowBalance: 0, nativeGhsBalance: 0,
        azmBalance: 12, googleId: `g-${id}`, appleId: null, influencerCode: `AMA${id}`, twoFactorSecret: 'SECRET', isTwoFactorEnabled: true,
        pinHash: 'pin', profilePictureUrl: 'https://cdn.example/a.png', displayName: 'Ama K', bio: 'hello', phoneNumber: '+233200000000',
        phoneVerified: true, phoneHash: 'hash', country: 'GH', legalName: 'Ama Kwarteng', idType: 'GHANA_CARD', idNumber: 'GHA-1',
        idImageFront: 'f.png', idImageBack: 'b.png', fcmToken: 'fcm', kycStatus: 'VERIFIED', azamanId: `AZM-00000000${id}`,
        discoverable: true, referredByCode: 'KOFI1', moolrePaymentId: `mp-${id}`, tatumPolygonAddress: '0xabc',
        paymentDetails: { bank: 'x' }, customShortcuts: ['a'], settingsPreferences: { a: 1 }, notificationPrefs: { a: 1 },
        selectedTheme: 'mars', lastLoginAt: new Date(), lastSeenAt: new Date(), isOnline: true, loginStreak: 4,
        howHeard: 'FRIEND_OR_FAMILY', howHeardDetail: 'x', onboardingInterests: ['EAT'], referredByUserId: 99, referralAppliedAt: new Date(),
        proofOfResidencyUrl: 'p.png', proofOfResidencyRejectionReason: 'blurry', failedLoginAttempts: 2, lockedUntil: null,
        ...extra,
    };
}

// The switch is ON with the dry run OFF unless a test says otherwise: it is what the erasure re-reads.
const liveSetting = (extra = {}) => ({ id: 1, enabled: true, dryRun: false, graceDays: 30, armedById: null, armedAt: null, updatedById: 1, updatedAt: NOW, ...extra });

const base = (extra = {}) => ({
    user: [person(10), person(11, { username: 'kofi', email: 'kofi@example.com', googleId: null, isTwoFactorEnabled: false })],
    accountDeletionSetting: [liveSetting()],
    ...extra,
});

function store(seed) {
    return createStore(base(seed));
}

// One request, due now, for user 10.
const dueRequest = (extra = {}) => ({
    id: 'req-1', userId: 10, activeKey: '10', erasureRef: 'ER-aaaaaaaaaaaaaaaaaaaaaaaa', status: 'PENDING', reasonCode: null,
    requestedAt: new Date(NOW.getTime() - 31 * DAY), scheduledFor: new Date(NOW.getTime() - DAY), nextAttemptAt: null, attempts: 0,
    lastError: null, lastBlockers: null, lastCheckedAt: null, dryRunReport: null, processingStartedAt: null, cancelledAt: null,
    completedAt: null, summary: null, forfeitAcknowledgedAt: new Date(NOW.getTime() - 31 * DAY), forfeitSnapshot: { azmPoints: '12' }, createdAt: new Date(NOW.getTime() - 31 * DAY), updatedAt: new Date(NOW.getTime() - 31 * DAY),
    ...extra,
});

// Money and shared rows for user 10 that an erasure must leave exactly as they are.
const financialRows = () => ({
    withdrawal: [{ id: 1, amount: 5, payoutMethod: 'MOMO', network: null, destination: '+233200000000', status: 'COMPLETED', userId: 10, totalGasFee: 0, vendorGasShare: 0, adminGasShare: 0, createdAt: new Date(), updatedAt: new Date() }],
    transactionHistory: [{ id: 't1', userId: 10, type: 'DEPOSIT', amountUsdc: 5, feeUsdc: 0, payerMsisdn: '+233200000000', status: 'COMPLETED', createdAt: new Date() }],
    
    savingsDeposit: [{ id: 's1', userId: 10 }],
    azmRewardLog: [{ id: 'a1', userId: 10 }],
    walletAddress: [{ id: 'w1', userId: 10, address: '0xabc' }],
});

module.exports = { NOW, DAY, person, base, store, dueRequest, financialRows, liveSetting, createStore };
