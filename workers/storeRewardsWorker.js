// workers/storeRewardsWorker.js
// =============================================================================
// Scheduled work for store rewards, run on the in-process scheduler
// (src/workers/index.js), exactly as the other workers are.
//
//   _expiryTick()  writes EXPIRED onto vouchers whose date has passed. Reads
//                  never depend on it (a voucher is expired by its date the
//                  moment it passes); it only keeps the stored status honest.
//   _reconcileTick()  settles or lets go the vouchers applied at checkout whose
//                  order has since been paid or has died (a safety net for the
//                  paid-order hooks; not stopped by the kill switch).
//   _drawTick()    runs the weekly draw for every business that has it on, for
//                  the last closed week in that business's own timezone. A
//                  second run for the same week returns the stored draw and
//                  grants nothing, so an hourly tick is safe, and two instances
//                  at once are settled by the unique (business, week) index.
//
// The platform kill switch stops both. A database without the store rewards
// tables answers "not installed" and the tick does nothing.
// =============================================================================
'use strict';

const logger = require('../src/config/logger');
const { getLimits, StoreRewardsError } = require('../services/storeRewards/limits');
const { expireDueGrants } = require('../services/storeRewards/redemptionService');
const { reconcileReservations } = require('../services/storeRewards/checkoutService');
const { runWeeklyDraw } = require('../services/storeRewards/drawService');

const PAGE = 100;
const MAX_PAGES = 50;

const notInstalled = (err) => Boolean(err && (err.code === 'P2021' || err.code === 'P2022'));

class StoreRewardsWorker {
    constructor(prisma, { clock = () => new Date() } = {}) {
        this.prisma = prisma;
        this.clock = clock;
        this.running = { expiry: false, draw: false, reconcile: false };
    }

    async _guard(name, fn) {
        if (this.running[name]) return { skipped: 'ALREADY_RUNNING' };
        this.running[name] = true;
        try {
            const limits = await getLimits(this.prisma);
            if (limits.killSwitch) return { skipped: 'KILL_SWITCH' };
            return await fn();
        } catch (err) {
            if (notInstalled(err)) return { skipped: 'NOT_INSTALLED' };
            logger.error({ err: err && err.message }, `[StoreRewardsWorker] ${name} tick failed`);
            return { failed: true };
        } finally {
            this.running[name] = false;
        }
    }

    /** Expire lapsed vouchers, a page at a time, until none are due. */
    _expiryTick() {
        return this._guard('expiry', async () => {
            let expired = 0;
            for (let i = 0; i < MAX_PAGES; i += 1) {
                const r = await expireDueGrants(this.prisma, { now: this.clock(), limit: 500 });
                expired += r.expired;
                if (r.expired < 500) break;
            }
            if (expired) logger.info({ expired }, '[StoreRewardsWorker] vouchers expired');
            return { expired };
        });
    }

    /**
     * The safety net for vouchers applied at checkout: settle the ones whose
     * order is paid and let go the ones whose order was cancelled, expired or
     * refunded, in case a paid-order hook missed. It does NOT stop for the
     * platform kill switch: it only finishes what orders already did.
     */
    async _reconcileTick() {
        if (this.running.reconcile) return { skipped: 'ALREADY_RUNNING' };
        this.running.reconcile = true;
        try {
            const r = await reconcileReservations(this.prisma, { now: this.clock(), limit: 500 });
            if (r.settled || r.freed) logger.info(r, '[StoreRewardsWorker] applied vouchers reconciled');
            return r;
        } catch (err) {
            if (notInstalled(err)) return { skipped: 'NOT_INSTALLED' };
            logger.error({ err: err && err.message }, '[StoreRewardsWorker] reconcile tick failed');
            return { failed: true };
        } finally {
            this.running.reconcile = false;
        }
    }

    /** Run the draw for every business that has it switched on. */
    _drawTick() {
        return this._guard('draw', async () => {
            const result = { checked: 0, ran: 0, alreadyRun: 0, notRun: 0, failed: 0 };
            let after = null;
            for (let i = 0; i < MAX_PAGES; i += 1) {
                const programs = await this.prisma.storeRewardProgram.findMany({
                    where: { enabled: true, drawEnabled: true, ...(after ? { id: { gt: after } } : {}) },
                    orderBy: { id: 'asc' }, take: PAGE, select: { id: true, businessProfileId: true },
                });
                if (!programs.length) break;
                for (const p of programs) {
                    result.checked += 1;
                    try {
                        const out = await runWeeklyDraw(this.prisma, { businessProfileId: p.businessProfileId, actorUserId: null, now: this.clock() });
                        if (out.alreadyRun) result.alreadyRun += 1; else result.ran += 1;
                    } catch (err) {
                        // A program that is paused, ended or has the draw off is a normal "not today".
                        if (err instanceof StoreRewardsError) { result.notRun += 1; continue; }
                        if (notInstalled(err)) throw err;
                        result.failed += 1;
                        logger.error({ err: err && err.message, businessProfileId: p.businessProfileId }, '[StoreRewardsWorker] draw failed');
                    }
                }
                after = programs[programs.length - 1].id;
                if (programs.length < PAGE) break;
            }
            if (result.ran) logger.info(result, '[StoreRewardsWorker] weekly draws run');
            return result;
        });
    }
}

module.exports = StoreRewardsWorker;
