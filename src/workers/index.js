/**
 * Worker Registry — registers all background workers with the BullMQ
 * distributed scheduler.
 *
 * When REDIS_URL is set, BullMQ guarantees each scheduled tick fires on
 * exactly ONE server instance. When REDIS_URL is absent, the scheduler
 * falls back to its local timer implementation.
 *
 * Workers are NOT started in test mode (NODE_ENV === 'test').
 */
async function startWorkers(app, {
    prisma,
    io,
    workerStatus,
    tradeSocketService,
    mtnDisbursementService,
    paymentFailoverService,
    emailService,
    smsService,
    notificationService,
    vaultService,
    susuService,
    smartRouteService,
    azmAuctionService,
    susuInitiationService,
}) {
    const logger = require('../../src/config/logger');
    const IS_TEST_ENV = process.env.NODE_ENV === 'test';
    const { getScheduler } = require('../../src/lib/bullScheduler');
    const scheduler = getScheduler();
    await scheduler.init();
    app.set('scheduler', scheduler);
    const register = async (name, schedule, handler, opts) => {
        if (IS_TEST_ENV) return;
        await scheduler.register(name, schedule, handler, opts);
    };

    const TradeWorker = require('../../workers/tradeWorker');
    const tradeWorker = new TradeWorker(prisma, io, tradeSocketService);
    const LeaderboardWorker = require('../../workers/leaderboardWorker');
    const leaderboardWorker = new LeaderboardWorker(prisma, io);
    const AnalyticsWorker = require('../../workers/analyticsWorker');
    const analyticsWorker = new AnalyticsWorker(prisma, app);
    const CfoWorker = require('../../workers/cfoWorker');
    const cfoWorker = new CfoWorker(prisma, io);
    const SavingsWorker = require('../../workers/savingsWorker');
    const savingsWorker = new SavingsWorker(prisma, io);
    const DepositReconciliationWorker = require('../../workers/depositReconciliationWorker');
    // r15 R15-B: durable status-query recovery for Moolre collections —
    // settles/fails stale pending deposits exactly once under the SAME
    // external reference (the P01 webhook remains the primary surface).
    const depositReconciliationWorker = new DepositReconciliationWorker(
        prisma,
        app.get('moolreCollectionService') || null,
        notificationService
    );

    const WithdrawalReconciliationWorker = require('../../workers/withdrawalReconciliationWorker');
    const withdrawalReconciliationWorker = new WithdrawalReconciliationWorker(
        prisma,
        io,
        paymentFailoverService || mtnDisbursementService,
        emailService,
        smsService,
        // §P0-2: the bank payout port is dependency-injected and default-off.
        // When it is not wired, BANK rows park with durable evidence instead of
        // being polled on the MoMo rail.
        app.get('moolreBankPayoutPort') || null
    );

    const PayoutBatchWorker = require('../../workers/payoutBatchWorker');
    const payoutBatchWorker = new PayoutBatchWorker(prisma, io, paymentFailoverService || mtnDisbursementService, notificationService);
    app.set('payoutBatchWorker', payoutBatchWorker);

    const EscrowExpiryWorker = require('../../workers/escrowExpiryWorker');
    const escrowExpiryWorker = new EscrowExpiryWorker(prisma, io, notificationService, {
        emitBalanceUpdate: app.get('emitBalanceUpdate')
    });
    app.set('escrowExpiryWorker', escrowExpiryWorker);

    const VaultWorker = require('../../workers/vaultWorker');
    const vaultWorker = new VaultWorker(prisma, vaultService, notificationService);
    const SusuWorker = require('../../workers/susuWorker');
    const susuWorker = new SusuWorker(prisma, susuService);
    const SmartRouteWorker = require('../../workers/smartRouteWorker');
    const smartRouteWorker = new SmartRouteWorker(prisma, smartRouteService);
    const AzmAuctionWorker = require('../../workers/azmAuctionWorker');
    const azmAuctionWorker = new AzmAuctionWorker(prisma, azmAuctionService);
    const OnchainSweepWorker = require('../../workers/onchainSweepWorker');
    const onchainSweepWorker = new OnchainSweepWorker(prisma, null);
    const DisappearingMessageWorker = require('../../workers/disappearingMessageWorker');
    const disappearingMessageWorker = new DisappearingMessageWorker(prisma);

    // Jobs that start moving money Azaman holds wait for that phase
    // (services/moneyPhase.js). Finishing what was started, and giving money
    // back, never waits: escrow-expiry, transit-settlements, matured vaults.
    const { PHASE, phaseReached } = require('../../services/moneyPhase');
    const mayStart = () => phaseReached(prisma, PHASE.HOLDS);
    const held = { register: (name, every, run) => register(name, every, async () => { if (await mayStart()) await run(); }) };

    await register('leaderboard', '0 0 * * 0', () => leaderboardWorker.computeWeeklyLeaderboard());
    await register('analytics', '0 * * * *', () => analyticsWorker.aggregateDailySnapshot());
    await register('cfo', '0 * * * *', () => cfoWorker.analyzeExpenses());
    await register('savings', String(60 * 60 * 1000), () => savingsWorker._checkReminders());
    // Settlement is a user-visible financial lifecycle. Keep the reconciliation
    // cadence short enough that a missed provider webhook is repaired quickly.
    await register('withdrawal-recon', String(30 * 1000), () => withdrawalReconciliationWorker._tick());
    await held.register('payout-batch', String(2 * 60 * 1000), () => payoutBatchWorker._tick());
    await register('deposit-recon', String(60 * 1000), () => depositReconciliationWorker._tick());
    await register('escrow-expiry', String(30 * 60 * 1000), () => escrowExpiryWorker._tick());
    await register('vault', String(60 * 60 * 1000), () => vaultWorker._tick({ mayStart }));
    await register('susu', String(60 * 1000), () => susuWorker._tick({ mayStart }));
    await held.register('smart-route', String(60 * 1000), () => smartRouteWorker._tick());
    await held.register('azm-auction', String(5 * 60 * 1000), () => azmAuctionWorker._tick());
    await register('onchain-sweep', String(60 * 60 * 1000), () => onchainSweepWorker._tick());

    // r22: dedicated custody recovery cadence. Customer withdrawals may not
    // wait for the hourly sweep worker to repair a crash window. Every pass
    // is idempotent + concurrency-safe (conditional CAS transitions), so a
    // 60s cadence — in BullMQ distributed mode OR the Redis-off single-
    // instance fallback — is safe.
    const CustodyRecoveryWorker = require('../../workers/custodyRecoveryWorker');
    const custodyRecoveryWorker = new CustodyRecoveryWorker(prisma, io);
    await register('custody-recovery', String(60 * 1000), () => custodyRecoveryWorker._tick());
    await register('disappearing-msg', String(60 * 1000), () => disappearingMessageWorker._tick());
    await register('stored-files', String(10 * 60 * 1000), () => require('../../services/storedFiles').cleanUp(prisma));
    await register('forgotten-files', '20 3 * * *', () => require('../../services/storedFiles').sweep(prisma));

    const proofOfReservesWorker = require('../../workers/proofOfReservesWorker');
    await register('proof-of-reserves', String(60 * 60 * 1000), () => proofOfReservesWorker.run());

    const noShowWorker = require('../../workers/reservationNoShowWorker');
    await register('no-show-sweep', '0 * * * *', async () => {
        const notify = notificationService && typeof notificationService.sendNotification === 'function'
            ? (n) => notificationService.sendNotification(n)
            : null;
        const results = await noShowWorker.sweepAll(prisma, { notify });
        logger.info({ results }, 'NoShowWorker: sweep complete');
    });

    const { sweepTransitReminders } = require('../../workers/transitReminderWorker');
    const { sweepExpiredAds } = require('../../workers/businessAdExpiryWorker');
    await register('transit-reminders', '*/15 * * * *', () => sweepTransitReminders(prisma, { notificationService }));
    // A vehicle's papers: 30, 7 and 1 day before the end, once each. In the day only.
    await register('vehicle-papers', '10 7-19 * * *', () => require('../../services/businessOS/vehiclePapers').remindPapers(app));
    // An invoice that repeats: the next one is made as a draft, and the shop is told.
    await register('invoice-repeats', '20 7-19 * * *', () => require('../../services/businessOS/invoiceDesk').repeatAll(app));
    // Ride: an arrived trip settles once its wait is over (a conductor's
    // Arrived pays nobody straight away).
    const { sweepDueTripSettlements } = require('../../workers/transitSettlementWorker');
    await register('transit-settlements', '*/5 * * * *', () => sweepDueTripSettlements(prisma));
    // Azaman's own testing businesses keep trips to book and a board to read.
    await register('testing-businesses', '35 * * * *', () => require('../../services/testingBusinessUpkeep').keepTestingBusinessesReady(prisma));
    // Dishes that were sold out for a day that is over go back on the menu.
    await register('sold-out-for-today', '*/5 * * * *', () => require('../../services/soldOutService').putBackDue(prisma));
    await register('expired-ads', '*/30 * * * *', () => sweepExpiredAds(prisma));

    const TransitBookingExpiryWorker = require('../../workers/transitBookingExpiryWorker');
    const transitBookingExpiryWorker = new TransitBookingExpiryWorker(prisma, io, notificationService);
    await register('transit-booking-expiry', String(5 * 60 * 1000), () => transitBookingExpiryWorker._tick());

    // Store rewards: lapsed vouchers are marked expired, and each business that
    // has the weekly draw on gets it for the week that just closed. Both stop
    // under the platform kill switch; a repeat draw for a week changes nothing.
    const StoreRewardsWorker = require('../../workers/storeRewardsWorker');
    const storeRewardsWorker = new StoreRewardsWorker(prisma);
    // Account deletion (15 Dec 2026): hourly. Does nothing until an admin switches deletion on, and only checks and reports until the dry run is switched off.
    const AccountDeletionWorker = require('../../workers/accountDeletionWorker');
    const { createNotifier: createDeletionNotifier } = require('../../services/accountDeletion/notices');
    const accountDeletionWorker = new AccountDeletionWorker(prisma, {
        notifier: createDeletionNotifier({ notificationService, emailService: require('../../services/emailService') }),
        // An erased person's live sockets are closed at once (the room is joined at connect and only checks isDeleted then).
        disconnectUser: async (userId) => { const io = app.get('socketio'); if (io) io.in(`user_${userId}`).disconnectSockets(true); },
    });
    await register('account-deletion', '17 * * * *', () => accountDeletionWorker.tick());
    // Texted codes and attempt budgets kept in PostgreSQL (no Redis): forget
    // the ones past use.
    if (smsService && typeof smsService.cleanUpCodes === 'function') {
        await register('sms-code-cleanup', '23 * * * *', () => smsService.cleanUpCodes());
    }
    // What people looked at in Shop and Eat: forget what is old, and what was
    // counted for people who switched "Picks for you" off. Counts only in the log.
    await register('item-interest-tidy', '41 3 * * *', async () => {
        const { old, off } = await require('../../services/marketplace/itemSignals').tidy(prisma);
        if (old || off) logger.info({ old, off }, '[item-interest] tidied');
    });
    // The figures the Shop and Eat feeds rank by. Both do nothing while browsing is switched off.
    const feedFigures = require('../../services/marketplace/ranking/refresh');
    await register('item-figures', '*/15 * * * *', () => feedFigures.often(prisma));
    await register('item-pairs', '11 4 * * *', () => feedFigures.daily(prisma));
    await register('store-rewards-expiry', '*/15 * * * *', () => storeRewardsWorker._expiryTick());
    await register('store-rewards-draw', '5 * * * *', () => storeRewardsWorker._drawTick());
    await register('store-rewards-reconcile', '*/10 * * * *', () => storeRewardsWorker._reconcileTick());

    // Unpaid orders past their window are cancelled and the customer told why
    // (services/orderExpiryService; windows are settings). Every minute is cheap:
    // the scan is indexed on status and each cancel is a conditional claim.
    const { sweepUnpaidOrders } = require('../../services/orderExpiryService');
    await register('order-expiry', String(60 * 1000), async () => {
        const r = await sweepUnpaidOrders(prisma, { io, notificationService });
        if (r.cancelled || r.errors) logger.info({ r }, 'OrderExpiry: sweep complete');
    });

    // Stay requests the hotel did not answer, or guests who did not pay, in time
    // (services/bookingExpiryService; windows are settings).
    const { sweepPendingStays } = require('../../services/bookingExpiryService');
    await register('stay-expiry', String(60 * 1000), async () => {
        const r = await sweepPendingStays(prisma, { notificationService });
        if (r.released || r.errors) logger.info({ r }, 'StayExpiry: sweep complete');
    });

    // A request about to be closed unanswered: whoever it waits for hears once,
    // half an hour before (services/reservationWaiting). Every kind of business.
    const { sweepAnswerReminders } = require('../../services/reservationWaiting');
    await register('reservation-reminder', String(60 * 1000), async () => {
        const r = await sweepAnswerReminders(prisma, { notificationService, io });
        if (r.reminded || r.errors) logger.info({ r }, 'ReservationReminder: sweep complete');
    });

    // Rooms that wait for a clean nobody was asked for, or that a guest who is
    // gone still holds, are put right (services/hotelRoomRepair).
    const { sweepStuckRooms } = require('../../services/hotelRoomRepair');
    await register('hotel-room-repair', String(5 * 60 * 1000), async () => {
        const r = await sweepStuckRooms(prisma);
        if (r.repaired || r.errors) logger.info({ r }, 'HotelRoomRepair: sweep complete');
    });

    // Support shifts start and end by the clock: what waits is given to whoever
    // is on, and what someone left unanswered goes back (services/support/routing).
    const { handOut } = require('../../services/support/routing');
    await register('support-desk', String(60 * 1000), async () => {
        const given = await handOut(prisma, { notificationService });
        if (given.size) logger.info({ people: given.size }, 'SupportDesk: conversations given out');
    });

    const webhookDispatcher = require('../../services/webhookDispatcher');
    await register('webhook-retry', '*/2 * * * *', async () => {
        const count = await webhookDispatcher.processRetryQueue();
        if (count > 0) logger.info({ count }, 'WebhookRetry: processed stuck deliveries');
    });
    const webhookController = require('../../controllers/webhookController');
    await register('webhook-delivery-retry', '*/2 * * * *', async () => {
        await webhookController.processRetries(prisma);
    });

    if (!IS_TEST_ENV) {
        const SusuCycleService = require('../../services/susu/susuCycle.service');
        const SusuCycleSchedulerV2 = require('../../workers/susuCycleSchedulerV2');
        const SusuReminderCron = require('../../workers/susuReminderCron');
        const PorExpirySweep = require('../../workers/porExpirySweep');
        const startV2Workers = async () => {
            const start = Date.now();
            const MAX_WAIT_MS = 30 * 60 * 1000;
            while (!app.get('azamanTreasuryUserId') && Date.now() - start < MAX_WAIT_MS) {
                await new Promise(r => setTimeout(r, 5000));
            }
            const treasuryUserId = app.get('azamanTreasuryUserId');
            if (!treasuryUserId) {
                logger.warn('SusuV2 Workers: treasury cache not resolved within 30 min. Cycle/reminder/PoR workers NOT started.');
                return;
            }
            const susuCycleService = new SusuCycleService(prisma, {
                susuVouchService: app.get('susuVouchService'),
                susuMemberService: app.get('susuMemberService'),
                adminWarRoomService: app.get('adminWarRoomService'),
                notificationService,
                io,
                treasuryUserId,
            });
            app.set('susuCycleService', susuCycleService);
            const cycleSchedulerV2 = new SusuCycleSchedulerV2(prisma, susuCycleService);
            const reminderCron = new SusuReminderCron(prisma, notificationService);
            const porExpirySweep = new PorExpirySweep(prisma, app.get('susuMemberService'), notificationService);
            await scheduler.register('susu-cycle-v2', String(60 * 1000), () => cycleSchedulerV2._tick({ mayStart }));
            await scheduler.register('susu-reminder', String(5 * 60 * 1000), () => reminderCron._tick());
            await scheduler.register('por-expiry', String(60 * 1000), () => porExpirySweep._tick());
            app.set('susuCycleSchedulerV2', cycleSchedulerV2);
            app.set('susuReminderCron', reminderCron);
            app.set('porExpirySweep', porExpirySweep);
            logger.info('[SusuV2] Workers registered with distributed scheduler');
        };
        startV2Workers().catch(err => logger.error({ err }, 'SusuV2 workers startup error'));

        const SusuInitiationSweep = require('../../workers/susuInitiationSweep');
        const susuInitiationSweep = new SusuInitiationSweep(prisma, susuInitiationService);
        await scheduler.register('susu-initiation', String(60 * 1000), () => susuInitiationSweep._tick());
        app.set('susuInitiationSweep', susuInitiationSweep);
    }

    if (!IS_TEST_ENV) {
        const gracefulShutdown = async () => {
            await scheduler.closeAll();
            process.exit(0);
        };
        process.on('SIGTERM', gracefulShutdown);
        process.on('SIGINT', gracefulShutdown);
    }

    Object.assign(workerStatus, {
        leaderboardWorker: IS_TEST_ENV ? 'disabled_in_test' : 'running',
        analyticsWorker: IS_TEST_ENV ? 'disabled_in_test' : 'running',
        cfoWorker: IS_TEST_ENV ? 'disabled_in_test' : 'running',
        savingsWorker: IS_TEST_ENV ? 'disabled_in_test' : 'running',
        withdrawalReconciliationWorker: IS_TEST_ENV ? 'disabled_in_test' : 'running',
        payoutBatchWorker: IS_TEST_ENV ? 'disabled_in_test' : 'running',
        vaultWorker: IS_TEST_ENV ? 'disabled_in_test' : 'running',
        susuWorker: IS_TEST_ENV ? 'disabled_in_test' : 'running',
        smartRouteWorker: IS_TEST_ENV ? 'disabled_in_test' : 'running',
        azmAuctionWorker: IS_TEST_ENV ? 'disabled_in_test' : 'running',
        onchainSweepWorker: IS_TEST_ENV ? 'disabled_in_test' : 'running',
        disappearingMessageWorker: IS_TEST_ENV ? 'disabled_in_test' : 'running',
        storeRewardsWorker: IS_TEST_ENV ? 'disabled_in_test' : 'running',
        accountDeletionWorker: IS_TEST_ENV ? 'disabled_in_test' : 'running',
        proofOfReservesWorker: IS_TEST_ENV ? 'disabled_in_test' : 'running',
        // transit-reminders is registered below on the same scheduler as the
        // workers above; surfaced here so /health can observe the job at all
        // (a failing sweep must be visible, not silent).
        transitReminderWorker: IS_TEST_ENV ? 'disabled_in_test' : 'running',
        tradeWorker: IS_TEST_ENV ? 'disabled_in_test' : 'pending_listen',
    });

    return { tradeWorker, withdrawalReconciliationWorker };
}

module.exports = { startWorkers };