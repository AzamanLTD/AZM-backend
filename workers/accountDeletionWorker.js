// workers/accountDeletionWorker.js
// =============================================================================
// The schedule behind account deletion. Hourly, it looks for requests whose grace
// period has ended and, only if an admin has switched deletion on:
//
//   dry run ON (the default)  checks each one, stores a report of what it WOULD
//                             erase and what blocks it, and changes nothing else.
//   dry run OFF               claims the request and erases the account in one
//                             transaction (services/accountDeletion/erasureService).
//
// With deletion switched off, or the setting unreadable, the worker does nothing
// at all. A request held back by a blocker is looked at again a day later and the
// person is told once. A request that fails keeps its reason (a code, never data)
// and is retried a day later; it is never marked done.
// =============================================================================
'use strict';

const logger = require('../src/config/logger');
const { getSetting } = require('../services/accountDeletion/setting');
const { computeBlockers, computeForfeits } = require('../services/accountDeletion/blockers');
const { audit } = require('../utils/audit');
const { previewErasure, eraseAccount } = require('../services/accountDeletion/erasureService');
const { STATUS, STALE_PROCESSING_MS, RETRY_AFTER_MS, MAX_BATCH, ALERT_AFTER_FAILURES, MAX_FAILURES } = require('../services/accountDeletion/constants');

class AccountDeletionWorker {
    // disconnectUser(userId) closes the person's live sockets once they are erased; it is given by the
    // server (it holds the socket server) and is optional.
    constructor(prisma, { notifier = null, now = () => new Date(), disconnectUser = null } = {}) {
        this.prisma = prisma;
        this.disconnectUser = disconnectUser;
        this.notifier = notifier;
        this.now = now;
        this._running = false;
    }

    async tick() {
        if (this._running) return { skipped: 'running' };
        this._running = true;
        try {
            let setting;
            try {
                setting = await getSetting(this.prisma);
            } catch (err) {
                logger.error({ err }, '[accountDeletion] setting unreadable; doing nothing');
                return { skipped: 'setting-unreadable' };
            }
            if (!setting.enabled) return { skipped: 'disabled' };

            const now = this.now();
            await this._releaseStale(now);

            const due = await this.prisma.accountDeletionRequest.findMany({
                where: {
                    status: STATUS.PENDING,
                    scheduledFor: { lte: now },
                    // A request that has failed MAX_FAILURES times stops retrying by itself; an admin sees it.
                    attempts: { lt: MAX_FAILURES },
                    OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: now } }],
                },
                orderBy: { scheduledFor: 'asc' },
                take: MAX_BATCH,
            });

            const result = { dryRun: setting.dryRun, looked: due.length, erased: 0, blocked: 0, failed: 0, reported: 0, held: 0 };
            for (const request of due) {
                const outcome = setting.dryRun ? await this._dryRun(request, now) : await this._erase(request, now);
                result[outcome] += 1;
            }
            return result;
        } finally {
            this._running = false;
        }
    }

    // A claim whose worker died. The erasure is one transaction, so a claim that
    // never finished left the account exactly as it was.
    async _releaseStale(now) {
        await this.prisma.accountDeletionRequest.updateMany({
            where: { status: STATUS.PROCESSING, processingStartedAt: { lt: new Date(now.getTime() - STALE_PROCESSING_MS) } },
            data: { status: STATUS.PENDING, processingStartedAt: null },
        });
    }

    async _dryRun(request, now) {
        try {
            const blockers = await computeBlockers(this.prisma, request.userId, { now });
            const forfeits = await computeForfeits(this.prisma, request.userId);
            const steps = await previewErasure(this.prisma, request.userId);
            const report = {
                at: now.toISOString(),
                wouldErase: blockers.length === 0,
                blockers: blockers.map((b) => ({ code: b.code, count: b.count || null })),
                forfeits: forfeits ? Object.keys(forfeits) : null,
                forfeitAcknowledged: Boolean(request.forfeitAcknowledgedAt),
                statements: Object.fromEntries(steps.map((s) => [s.id, s.count])),
            };
            await this.prisma.accountDeletionRequest.update({
                where: { id: request.id },
                // lastBlockers is NOT set here: it is what the person was last told about, so a dry run
                // must not make the first real run think they were already told.
                data: { dryRunReport: report, lastCheckedAt: now, nextAttemptAt: new Date(now.getTime() + RETRY_AFTER_MS), lastError: null },
            });
            return 'reported';
        } catch (err) {
            await this._fail(request, now, err);
            return 'failed';
        }
    }

    async _erase(request, now) {
        // The claim: only one worker, once, gets past this line for a request.
        const claim = await this.prisma.accountDeletionRequest.updateMany({
            where: { id: request.id, status: STATUS.PENDING },
            data: { status: STATUS.PROCESSING, processingStartedAt: now },
        });
        if (claim.count !== 1) return 'failed';

        let result;
        try {
            result = await eraseAccount({ prisma: this.prisma, request, now });
        } catch (err) {
            await this._fail(request, now, err, { release: true });
            return 'failed';
        }

        if (result.outcome === 'HELD') {
            // The switch was turned off (or the dry run back on) while this waited: nothing was done.
            await this.prisma.accountDeletionRequest.update({ where: { id: request.id }, data: { status: STATUS.PENDING, processingStartedAt: null } });
            return 'held';
        }
        if (result.outcome === 'BLOCKED') {
            const firstTime = !Array.isArray(request.lastBlockers) || request.lastBlockers.length === 0;
            await this.prisma.accountDeletionRequest.update({
                where: { id: request.id },
                data: {
                    status: STATUS.PENDING, processingStartedAt: null, lastBlockers: result.blockers, lastCheckedAt: now,
                    nextAttemptAt: new Date(now.getTime() + RETRY_AFTER_MS), lastError: null,
                },
            });
            if (firstTime) await this._tell('blocked', { userId: request.userId, email: await this._emailOf(request.userId), blockers: result.blockers });
            return 'blocked';
        }
        if (result.outcome === 'ERASED') {
            await this._tell('erased', { email: result.contact && result.contact.email });
            if (this.disconnectUser) {
                try { await this.disconnectUser(request.userId); } catch (err) { logger.warn({ err }, '[accountDeletion] could not close live sockets'); }
            }
        }
        return 'erased';
    }

    async _emailOf(userId) {
        const u = await this.prisma.user.findUnique({ where: { id: userId }, select: { email: true } });
        return u ? u.email : null;
    }

    async _fail(request, now, err, { release = false } = {}) {
        // A code, never the message: a database error can quote the data.
        const reason = String((err && (err.code || err.name)) || 'ERROR').slice(0, 60);
        logger.error({ err, requestId: request.id }, '[accountDeletion] request failed');
        try {
            const failures = (request.attempts || 0) + 1;
            await this.prisma.accountDeletionRequest.update({
                where: { id: request.id },
                data: {
                    ...(release ? { status: STATUS.PENDING, processingStartedAt: null } : {}),
                    lastError: reason, attempts: { increment: 1 }, nextAttemptAt: new Date(now.getTime() + RETRY_AFTER_MS),
                },
            });
            // attempts counts FAILURES only (a request held back by a blocker is not a failure). It is
            // reported once at ALERT_AFTER_FAILURES, and stops retrying at MAX_FAILURES.
            if (failures === ALERT_AFTER_FAILURES || failures === MAX_FAILURES) {
                const limit = failures === MAX_FAILURES;
                logger.error({ requestId: request.id, failures, reason }, `[accountDeletion] ALERT: a deletion request keeps failing${limit ? ' and has stopped retrying' : ''}`);
                await audit(this.prisma, {
                    actorId: null, actorName: 'account-deletion-worker', action: limit ? 'ACCOUNT_DELETION_RETRY_LIMIT' : 'ACCOUNT_DELETION_RETRY_ALERT',
                    targetType: 'SYSTEM', targetId: request.id, metadata: { requestId: request.id, failures, reason },
                });
            }
        } catch (inner) {
            logger.error({ err: inner, requestId: request.id }, '[accountDeletion] could not record the failure');
        }
    }

    async _tell(kind, payload) {
        if (!this.notifier) return;
        try {
            await this.notifier[kind](payload);
        } catch (err) {
            logger.warn({ err }, '[accountDeletion] notice failed');
        }
    }
}

module.exports = AccountDeletionWorker;
