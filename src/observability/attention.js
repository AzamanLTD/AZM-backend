'use strict';
// =============================================================================
// GET /api/admin/system-health/attention — work that is waiting for a person.
//
// One count per queue with the date of its oldest item, so the System page can
// say "2 things need you" and link to the page where each is handled. Every
// queue keeps the permission of the page that handles it: an admin without it
// gets the queue's name and the right it needs, and no count. A queue that
// cannot be read says so and is never reported as empty.
// =============================================================================
const logger = require('../config/logger');
const { adminRoleHolds } = require('../../middleware/requireEffectivePermission');
const reconciliation = require('../services/reconciliationOperatorService');
const { cached, limited } = require('./cachedRead');
const { REAL_BUSINESS } = require('../../services/testingBusiness');

const HOUR = 3_600_000;
const STUCK_AFTER_HOURS = 24;

/** Count the rows and find the oldest, in one query. */
const aggregate = (model, where, field = 'createdAt') => ({
    query: prisma => prisma[model].aggregate({
        where: typeof where === 'function' ? where() : where,
        _count: { _all: true }, _min: { [field]: true },
    }),
    result: row => ({ count: row._count._all, oldestAt: row._min[field] }),
});

const countOnly = (model, where) => ({
    query: prisma => prisma[model].count({ where }),
    result: count => ({ count, oldestAt: null }),
});

async function oldest(prisma, model, where, field) {
    const { query, result } = aggregate(model, where, field);
    const [row] = await limited(prisma, [query(prisma)]);
    return result(row);
}

const QUEUES = [
    { key: 'withdrawals', label: 'Withdrawals waiting for approval', permission: 'withdrawals.review',
        async read(prisma) {
            const all = await oldest(prisma, 'withdrawal', { status: 'PENDING' });
            if (!all.count) return { ...all, stuck: 0 };
            const [stuck] = await limited(prisma, [prisma.withdrawal.count({ where: { status: 'PENDING', createdAt: { lt: new Date(Date.now() - STUCK_AFTER_HOURS * HOUR) } } })]);
            return { ...all, stuck };
        } },
    { key: 'payoutReview', label: 'Payouts stopped for a check by hand', permission: 'withdrawals.review',
        read: (prisma) => oldest(prisma, 'withdrawal', { status: 'NEEDS_MANUAL_REVIEW' }) },
    { key: 'reconciliation', label: 'Money records that do not match', permission: 'reconciliation.view',
        async read(prisma) {
            const found = await reconciliation.readCounts(prisma);
            return { count: found.openExceptions, oldestAt: found.oldestOpenCaseAt, stuckDeposits: found.stuckPendingDeposits };
        } },
    { key: 'tradeDisputes', label: 'Trades in dispute', permission: 'disputes.view',
        ...aggregate('trade', { status: 'DISPUTED' }) },
    { key: 'escrowDisputes', label: 'Order and booking disputes', permission: 'disputes.view',
        ...aggregate('escrowDispute', { status: { not: 'RESOLVED' } }) },
    { key: 'shopSaysNotPaid', label: 'Payments a shop says it did not get', permission: 'disputes.view',
        read: (prisma) => require('../../services/outsidePayments/problems').countProblems(prisma) },
    { key: 'refundsOwed', label: 'Money shops still owe back to customers', permission: 'disputes.view',
        read: (prisma) => require('../../services/outsidePayments/problems').countRefunds(prisma) },
    { key: 'support', label: 'People waiting for an answer', permission: 'support.desk',
        read: (prisma) => oldest(prisma, 'supportConversation', { status: { in: ['NEW', 'OPEN'] }, waitingSince: { not: null } }, 'waitingSince') },
    { key: 'receivingAccounts', label: 'Receiving accounts to check', permission: 'users.kyc_approve',
        read: (prisma) => require('../../services/shopReceipts').waiting(prisma) },
    { key: 'reports', label: 'People and content reported', permission: 'messages.view',
        async read(prisma) {
            if (!prisma.contentReport) return { available: false, count: null, oldestAt: null, reason: 'Reports are not in this version of the server yet.' };
            return oldest(prisma, 'contentReport', { status: { in: ['OPEN', 'REVIEWING'] } });
        } },
    { key: 'identity', label: 'Identity checks', permission: 'users.view',
        // The account's own date is not when the check was sent in, so no age is given.
        ...countOnly('user', { kycStatus: 'PENDING' }) },
    { key: 'businesses', label: 'Businesses waiting to be verified', permission: 'users.view',
        ...countOnly('businessProfile', { kybStatus: 'PENDING', ...REAL_BUSINESS }) },
    { key: 'susu', label: 'Susu incidents', permission: null,
        read: (prisma) => oldest(prisma, 'adminWarRoomAlert', { acknowledgedAt: null }) },
    { key: 'deletions', label: 'Account deletions past their date', permission: 'users.view',
        ...aggregate('accountDeletionRequest', () => ({ status: 'PENDING', scheduledFor: { lt: new Date() } }), 'scheduledFor') },
];

// Keep the short transaction and one connection, but pay for its setup
// once per permission. Only simple counts opt in. Independent services
// keep their own limits and the order of the response stays unchanged.
function prepareReads(queues, ttl) {
    const groups = new Map();
    for (const queue of queues) {
        if (!queue.query) continue;
        if (!groups.has(queue.permission)) groups.set(queue.permission, []);
        groups.get(queue.permission).push(queue);
    }
    const readers = new Map();
    for (const group of groups.values()) {
        const batch = cached(ttl, async prisma => {
            try {
                const rows = await limited(prisma, group.map(queue => queue.query(prisma)));
                return rows.map((row, i) => group[i].result(row));
            } catch (error) {
                // One missing table or bad query must not hide healthy neighbours.
                // An outage or pool timeout, however, cannot benefit from retries.
                if (['P1001', 'P1002', 'P1017', 'P2024'].includes(error?.code)) throw error;
                const rows = [];
                for (const queue of group) {
                    try {
                        const [row] = await limited(prisma, [queue.query(prisma)]);
                        rows.push(queue.result(row));
                    } catch (err) {
                        logger.warn({ err, queue: queue.key }, '[system-view] queue could not be counted');
                        rows.push({ count: null, oldestAt: null, reason: 'This queue could not be counted.' });
                    }
                }
                return rows;
            }
        });
        group.forEach((queue, index) => readers.set(queue, async (prisma, samples) => {
            if (!samples.has(group)) samples.set(group, batch(prisma));
            return (await samples.get(group))[index];
        }));
    }
    return queues.map(queue => ({ ...queue, get: readers.get(queue) ?? cached(ttl, queue.read) }));
}

function createAttention({ queues = QUEUES, ttl = 20_000 } = {}) {
    const reads = prepareReads(queues, ttl);

    async function getAttention(req, res) {
        res.set('Cache-Control', 'private, no-store');
        const prisma = req.app.get('prisma');
        const items = [];
        const samples = new Map();
        // One queue at a time, so the page never takes more than one connection.
        for (const { key, label, permission, get } of reads) {
            if (permission && !adminRoleHolds(req, permission)) {
                items.push({ key, label, allowed: false, needs: permission, count: null, oldestAt: null, reason: 'Your admin role does not include this.' });
                continue;
            }
            try {
                items.push({ key, label, allowed: true, needs: permission, reason: null, ...(await get(prisma, samples)) });
            } catch (err) {
                logger.warn({ err, queue: key }, '[system-view] queue could not be counted');
                items.push({ key, label, allowed: true, needs: permission, count: null, oldestAt: null, reason: 'This queue could not be counted.' });
            }
        }
        return res.json({ success: true, data: { generatedAt: new Date().toISOString(), stuckAfterHours: STUCK_AFTER_HOURS, items } });
    }

    return { getAttention };
}

module.exports = { ...createAttention(), createAttention };
