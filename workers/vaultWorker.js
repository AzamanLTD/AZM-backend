// workers/vaultWorker.js
// =============================================================================
// AZAMAN — VAULT WORKER  (Master Sprint, 2026-05-27)
//
// Two responsibilities, both swept on a 1-hour interval:
//
//   1. Auto-rule firing
//      Scans Vault.autoRuleEnabled = true AND autoRuleNextRun <= now.
//      Calls vaultService.runAutoRule(vault). When the call returns
//      `{ ok: false, status: 'INSUFFICIENT' }`, we check the user's
const logger = require('../src/config/logger');
const { isClosedAccountRefusal, flagClosedAccount, isFlagged } = require('../services/accountDeletion/lateMoney');
//      idle availableBalance: if it's >= the shortfall we fire the
//      Duolingo-style "streak at risk" push so the user can move idle
//      funds before the streak resets.
//
//   2. Maturity sweep
//      Scans Vault.status = 'ACTIVE' AND maturityDate <= now and
//      hands each one to vaultService.completeMatured(...).
// =============================================================================

class VaultWorker {
    constructor(prisma, vaultService, notificationService) {
        this.prisma = prisma;
        this.vaultService = vaultService;
        this.notificationService = notificationService;
        this.interval = null;
        this._running = false; // overlap guard — see _tick
    }

    start(intervalMs = 60 * 60 * 1000) {
        logger.info('[VaultWorker] Started — sweeping every 60 minutes');
        this._tick();
        this.interval = setInterval(() => this._tick(), intervalMs);
    }

    stop() {
        if (this.interval) clearInterval(this.interval);
    }

    /** `mayStart`: may money begin to move now? A matured vault is paid out either way. */
    async _tick({ mayStart = async () => true } = {}) {
        // Overlap guard: runAutoRule is a stale-read TOCTOU (the due-list
        // findMany happens before runAutoRule re-stamps autoRuleNextRun), so
        // two concurrent ticks would BOTH execute the same due auto-rule and
        // move money twice. The scheduler never overlaps ticks by design; this
        // flag makes that guarantee local instead of trusting the scheduler.
        if (this._running) return;
        this._running = true;
        try {
            if (await mayStart()) await this._fireAutoRules().catch((e) => logger.error({ err: e }, '[VaultWorker.autoRules]'));
            await this._sweepMatured().catch((e) => logger.error({ err: e }, '[VaultWorker.matured]'));
        } finally {
            this._running = false;
        }
    }

    async _fireAutoRules() {
        const now = new Date();
        const due = await this.prisma.vault.findMany({
            where: {
                status: 'ACTIVE',
                autoRuleEnabled: true,
                autoRuleNextRun: { lte: now },
            },
            take: 50,
        });

        for (const vault of due) {
            try {
                const result = await this.vaultService.runAutoRule(vault);
                if (result.ok) continue;

                if (result.status === 'INSUFFICIENT') {
                    const idle = result.availableBalance;
                    const required = result.required;
                    const shortfall = result.shortfall;
                    // Duolingo cron: if user has idle funds covering the
                    // shortfall, fire a streak-at-risk nudge so they can
                    // top up the vault before the streak fully resets.
                    if (idle && idle.gt(0)) {
                        await this.notificationService
                            .sendNotification({
                                userId: vault.userId,
                                title: 'Your Savings Streak Is At Risk!',
                                body: `Your "${vault.name}" auto-deposit needs $${required.toFixed(2)} but only $${idle.toFixed(2)} is available. You're $${shortfall.toFixed(2)} short — but you have idle funds. Transfer them now to keep your streak.`,
                                category: 'VAULT',
                                actionPayload: {
                                    action: 'OPEN_VAULT',
                                    vaultId: vault.id,
                                    shortfall: Number(shortfall.toFixed(2)),
                                    idle: Number(idle.toFixed(2)),
                                },
                            })
                            .catch(() => {});
                    }
                }
            } catch (err) {
                logger.error(`[VaultWorker] auto-rule failed vault=${vault.id}:`, err.message);
            }
        }
    }

    async _sweepMatured() {
        const now = new Date();
        const matured = await this.prisma.vault.findMany({
            where: {
                status: 'ACTIVE',
                maturityDate: { lte: now },
            },
            take: 50,
        });
        for (const v of matured) {
            if (await isFlagged(this.prisma, 'VAULT_MATURITY', v.id)) continue;
            try {
                await this.vaultService.completeMatured(v);
            } catch (err) {
                if (isClosedAccountRefusal(err)) await flagClosedAccount(this.prisma, { userId: v.userId, source: 'VAULT_MATURITY', ref: v.id, amount: 0, currency: 'USDC', note: 'A matured vault could not pay out to a closed account; skipped.' });
                logger.error(`[VaultWorker] complete failed vault=${v.id}:`, err.message);
            }
        }
    }
}

module.exports = VaultWorker;
