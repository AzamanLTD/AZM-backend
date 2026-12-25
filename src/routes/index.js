/**
 * Route Registry — mounts all API route modules onto the Express app.
 */
function mountRoutes(app, {
    authLimiter,
    sessionLimiter,
    financialLimiter,
    businessMoneyLimiter,
    generalLimiter,
    tillLiveLimiter,
    webhookLimiter,
}) {
    const logger = require('../../src/config/logger');

    app.use('/api', require('../../middleware/apiVersioning'));
    app.use((req, res, next) => {
        const m = req.url.match(/^\/api\/v(\d+)(?=\/|\?|$)/);
        if (m) req.url = '/api' + req.url.slice(m[0].length);
        next();
    });
    app.use('/api', require('../../middleware/responseHelpers'));

    const prismaInjector = require('../../src/middleware/prismaInjector');
    app.use('/api', prismaInjector);
    // Azaman's testing businesses move no money, and say so in their own words.
    const { testingBusinessMoney } = require('../../middleware/testingBusinessMoney');
    app.use('/api', testingBusinessMoney({ limitersOf: limitersOfMoneyRoute({ generalLimiter, financialLimiter, businessMoneyLimiter }) }));
    app.use('/api', require('../../middleware/phaseOnePayments'));

    require('../observability/operations').mountClient(app, generalLimiter,
        require('../../middleware/banGuardMiddleware').protectActive);

    app.use('/api/public', generalLimiter, require('../../routes/publicRoutes'));
    // A till sale's receipt, for whoever holds its link.
    app.use('/api/public', generalLimiter, require('../../routes/tillLiveRoutes').publicRouter);
    const { adminBusinessScope } = require('../../middleware/adminBusinessScope');
    app.use(adminBusinessScope);
    // Compatibility replacement for /admin/stats with complete volume fields.
    // Mounted before the legacy admin router so existing clients immediately
    // receive fiatVolume24h/cryptoVolume24h without a breaking URL change.
    app.use('/api/admin', generalLimiter, require('../../routes/adminStatsRoutes'));
    // P2: non-destructive custody execution preflight/diagnostics (admin-only).
    app.use('/api/admin/custody', generalLimiter, require('../../routes/custodyRoutes'));
    // P2: Tatum KMS four-eye external validation (read-only, intentionally
    // unauthenticated per the KMS externalUrl protocol; topology/IP-allowlist
    // protected — see routes/kmsFourEyeRoutes.js).
    app.use('/api/internal/custody/kms', generalLimiter, require('../../routes/kmsFourEyeRoutes'));
    // Admin dine-in lifecycle projection: server-computed from the canonical
    // DineInTab/Invoice models; mounted before the legacy admin router.
    app.use('/api/admin', generalLimiter, require('../../routes/adminDineInRoutes'));
    mountAuth(app, { authLimiter, sessionLimiter, generalLimiter });
    app.use('/api/trades', financialLimiter, require('../../routes/tradeRoutes'));
    app.use('/api/ads', generalLimiter, require('../../routes/adRoutes'));
    app.use('/api/chat', generalLimiter, require('../../routes/chatRoutes'));
    app.use('/api/chat-upload', generalLimiter, require('../../routes/chatUploadRoutes'));
    app.use('/api/direct-messages', generalLimiter, require('../../routes/businessDirectMessageRoutes'));
    app.use('/api/wallet', financialLimiter, require('../../routes/walletRoutes'));
    app.use('/api/admin', generalLimiter, require('../../routes/adminRoutes'));
    app.use('/api/kyc', generalLimiter, require('../../routes/kycRoutes'));
    app.use('/api/notifications', generalLimiter, require('../../routes/notificationRoutes'));
    app.use('/api/deposit', webhookLimiter, require('../../routes/depositRoutes'));
    app.use('/api/withdraw', financialLimiter, require('../../routes/withdrawalRoutes'));
    app.use('/api/trade-accounts', generalLimiter, require('../../routes/tradeAccountRoutes'));
    app.use('/api/payout-destinations', generalLimiter, require('../../routes/payoutDestinationRoutes'));
    app.use('/api/bank-beneficiaries', financialLimiter, require('../../routes/bankBeneficiaryRoutes'));
    app.use('/api/admin/chat', generalLimiter, require('../../routes/adminChatRoutes'));
    // Starting a passkey sign-in is made before anyone is signed in and shows
    // whether an email has a passkey: the login limiter (5 a minute per
    // address) is on it as on passwords. Built on its own line for
    // scripts/route-checker.
    const passkeyLoginLimit = limitRoutes(authLimiter, PASSKEY_LOGIN_ROUTES);
    app.use('/api/security', generalLimiter, passkeyLoginLimit, require('../../routes/securityRoutes'));
    // §WP-H G: action-bound step-up capability (challenge + grant issuance).
    app.use('/api/step-up', financialLimiter, require('../../routes/stepUpRoutes'));
    app.use('/api/users', generalLimiter, require('../../routes/userRoutes'));
    // Onboarding (14 Dec 2026): handle check and hold (public), referral code (signed in).
    app.use('/api/handles', generalLimiter, require('../../routes/handleRoutes'));
    app.use('/api/referrals', generalLimiter, require('../../routes/referralRoutes'));
    // Early access (15 Dec 2026): ask to be told when a locked feature opens, and the launch-edition setting the app reads before sign-in.
    app.use('/api/early-access', generalLimiter, require('../../routes/earlyAccessRoutes'));
    app.use('/api/config', generalLimiter, require('../../routes/configRoutes'));
    // Account deletion (15 Dec 2026): the person's own request, status and cancel; admin read and the switch.
    app.use('/api/users/me', generalLimiter, require('../../routes/accountDeletionRoutes'));
    app.use('/api/account-deletions', generalLimiter, require('../../routes/accountDeletionRoutes').adminRouter);
    // A customer's saved delivery addresses and their shop orders' steps.
    app.use('/api/me', generalLimiter, require('../../routes/shopFulfilmentRoutes').customerRouter);
    // The basket a till is ringing up for them, and their receipts.
    app.use('/api/me', generalLimiter, require('../../routes/tillLiveRoutes').customerRouter);
    app.use('/api/stories', generalLimiter, require('../../routes/storyRoutes'));
    app.use('/api/stories', generalLimiter, require('../../routes/storyHighlightRoutes'));
    app.use('/api/loyalty', generalLimiter, require('../../routes/loyaltyRoutes'));
    // Store rewards (phase A): per-store programs, vouchers, the till and the weekly draw.
    app.use('/api/store-rewards', generalLimiter, require('../../routes/storeRewardsRoutes'));
    app.use('/api/contacts', generalLimiter, require('../../routes/contactRoutes'));
    app.use('/api/war-room', generalLimiter, require('../../routes/warRoomRoutes'));
    app.use('/api/ai', generalLimiter, require('../../routes/aiRoutes'));
    app.use('/api/admin/ai', generalLimiter, require('../../routes/aiRoutes'));
    app.use('/api/finance', financialLimiter, require('../../routes/financeRoutes'));
    app.use('/api/p2p', financialLimiter, require('../../routes/p2pRoutes'));
    app.use('/api/friends', generalLimiter, require('../../routes/friendRoutes'));
    app.use('/api/external-payments', generalLimiter, require('../../routes/externalPaymentRoutes'));
    app.use('/api/vendor', generalLimiter, require('../../routes/vendorStatsRoutes'));
    app.use('/api/savings', financialLimiter, require('../../routes/savingsRoutes'));
    app.use('/api/oracle', generalLimiter, require('../../routes/oracleRoutes'));
    app.use('/api/azm', generalLimiter, require('../../routes/azmRoutes'));
    app.use('/api/receipts', generalLimiter, require('../../routes/receiptRoutes'));
    app.use('/api/tickets', generalLimiter, require('../../routes/ticketRoutes'));
    app.use('/api/escrow', financialLimiter, require('../../routes/escrowRoutes'));
    // Standalone payment requests (Receive/Request UX). Mutations run under
    // the r42 idempotency authority (wired in-tx claim commit); the public
    // link endpoint is unauthenticated by contract. generalLimiter (not
    // financialLimiter) because creation moves no money — the requests that
    // DO move money (the P2P pay side of this flow) do not exist yet.
    app.use('/api/payment-requests', generalLimiter, require('../../routes/paymentRequestRoutes'));
    // Paying an invoice debits the payer: that one route also carries the
    // money limiter, as the other payment routes do. Built on its own line:
    // scripts/route-checker reads each app.use('<prefix>', ..., require(...))
    // line, and a call between the prefix and the require hid the mount.
    const businessMoneyLimit = limitRoutes(financialLimiter, BUSINESS_MONEY_ROUTES);
    app.use('/api/business', generalLimiter, businessMoneyLimit, require('../../routes/businessRoutes'));
    // MARKETPLACE MIX P1 (§3.1): public cross-business item discovery feed.
    // Read-only, public by contract (pre-login browsing), feature-flagged
    // via AZM_MARKETPLACE_DISCOVERY_ENABLED (404 until enabled).
    app.use('/api/discovery', generalLimiter, require('../../routes/discoveryRoutes'));
    app.use('/api/reservations', generalLimiter, require('../../routes/reservationRoutes'));
    app.use('/api/follows', generalLimiter, require('../../routes/followRoutes'));
    // Marketplace personalisation (Backend A): user-scoped saved businesses.
    // Distinct from follows by contract — private collection, no feed effect.
    app.use('/api/bookmarks', generalLimiter, require('../../routes/bookmarkRoutes'));
    // Marketplace personalisation (Backend C): per-viewer social-proof
    // aggregates (friends / friends-of-friends following a business).
    app.use('/api/social-proof', generalLimiter, require('../../routes/socialProofRoutes'));
    // Marketplace personalisation (Backend D): per-user "Show less like
    // this" recommendation feedback.
    app.use('/api/recommendation-feedback', generalLimiter, require('../../routes/recommendationFeedbackRoutes'));
    app.use('/api/ad-posts', generalLimiter, require('../../routes/adPostRoutes'));
    // Only paying a tab moves money (from the customer's wallet): that route
    // carries the money limiter. The rest of dine-in (the waiter's tab list,
    // polled every 20 seconds, opening a tab, one request per line added,
    // the bill) sat on it too, and used up the waiter's 10 money requests a
    // minute. Built on its own line for scripts/route-checker (see
    // businessMoneyLimit above).
    const dineInMoneyLimit = limitRoutes(financialLimiter, DINE_IN_MONEY_ROUTES);
    app.use('/api/dine-in', generalLimiter, dineInMoneyLimit, require('../../routes/dineInRoutes'));
    // A staff phone paired to a portal session (scans into the open page).
    app.use('/api/devices', generalLimiter, require('../../routes/devicePairingRoutes'));
    // Who may do what, for the signed-in person (read-only; permissions and outlets).
    app.use('/api/access', generalLimiter, require('../../routes/accessRoutes'));
    // Shared bills and "pay for me": paying a part of a bill (yours, or one a
    // friend sent you) debits the payer's cedi wallet and carries the money
    // limiter; reading the bill, splitting it and sending it to a friend do
    // not. Built on its own line for scripts/route-checker.
    const sharedBillMoneyLimit = limitRoutes(financialLimiter, SHARED_BILL_MONEY_ROUTES);
    app.use('/api/shared-bills', generalLimiter, sharedBillMoneyLimit, require('../../routes/sharedBillRoutes'));
    // A hotel guest's room bill (services/stayFolioService). Reads and adding
    // a companion only: paying goes through /api/shared-bills and /api/dine-in.
    app.use('/api/stays', generalLimiter, require('../../routes/stayRoutes'));
    // Presence ("You're at <venue>"): challenge/resolve, the person's session
    // and choices. Behind GlobalSettings.presenceEnabled (off); see
    // routes/presenceRoutes.js.
    app.use('/api/presence', generalLimiter, require('../../routes/presenceRoutes'));
    app.use('/api/showcases', generalLimiter, require('../../routes/showcaseRoutes'));
    app.use('/api/marketplace-finance', financialLimiter, require('../../routes/marketplaceFinanceRoutes'));
    app.use('/api/marketplace-seat-map', generalLimiter, require('../../routes/marketplaceSeatMapRoutes'));
    app.use('/api/journal', generalLimiter, require('../../routes/journalRoutes'));
    app.use('/api/e2ee', generalLimiter, require('../../routes/e2eeRoutes'));
    app.use('/api/marketplace-penalty', generalLimiter, require('../../routes/marketplacePenaltyRoutes'));
    app.use('/api/fraud', generalLimiter, require('../../routes/fraudRoutes'));
    // Blocking a person, and reporting a person or something they posted.
    app.use('/api/blocks', generalLimiter, require('../../routes/blockRoutes'));
    app.use('/api/reports', generalLimiter, require('../../routes/contentReportRoutes'));
    app.use('/api/support', generalLimiter, require('../../routes/supportRoutes'));
    app.use('/api/support-desk', generalLimiter, require('../../routes/supportDeskRoutes'));
    app.use('/api/calls', generalLimiter, require('../../routes/callLogRoutes'));
    app.use('/api/messages', generalLimiter, require('../../routes/messageActionRoutes'));
    app.use('/api/webhooks', generalLimiter, require('../../routes/webhookRoutes'));
    app.use('/api/orders', generalLimiter, require('../../routes/orderTrackingRoutes'));
    app.use('/api/wallet-pass', generalLimiter, require('../../routes/walletPassRoutes'));
    app.use('/api/round-up', generalLimiter, require('../../routes/roundUpRoutes'));
    app.use('/api/vaults', generalLimiter, require('../../routes/vaultYieldRoutes'));
    app.use('/api/vaults', financialLimiter, require('../../routes/vaultRoutes'));
    app.use('/api/shared-vaults', financialLimiter, require('../../routes/sharedVaultRoutes'));
    app.use('/api/group-chats', generalLimiter, require('../../routes/groupChatRoutes'));
    app.use('/api/conversations', generalLimiter, require('../../routes/conversationRoutes'));
    app.use('/api/susu', financialLimiter, require('../../routes/susuRoutes'));
    app.use('/api/credit-score', generalLimiter, require('../../routes/creditScoreRoutes'));
    app.use('/api/azm-gifts', generalLimiter, require('../../routes/azmGiftRoutes'));
    app.use('/api/proof-of-reserves', generalLimiter, require('../../routes/proofOfReservesRoutes'));
    app.use('/api/azm-convert', generalLimiter, require('../../routes/azmConversionRoutes'));
    app.use('/api/order-book', generalLimiter, require('../../routes/orderBookRoutes'));
    app.use('/api/multi-currency', generalLimiter, require('../../routes/multiCurrencyRoutes'));
    app.use('/api/cross-border-susu', generalLimiter, require('../../routes/crossBorderSusuRoutes'));
    app.use('/api/governance', generalLimiter, require('../../routes/governanceRoutes'));
    app.use('/api/smart-routes', financialLimiter, require('../../routes/smartRouteRoutes'));
    app.use('/api/azm-auction', generalLimiter, require('../../routes/azmAuctionRoutes'));
    app.use('/api/saved-momo', financialLimiter, require('../../routes/savedMomoRoutes'));
    app.use('/api/bills', generalLimiter, require('../../routes/billsRoutes'));
    app.use('/api/transit', generalLimiter, require('../../routes/transitRoutes'));

    app.use('/api/quotes', financialLimiter, require('../../routes/transactionQuoteRoutes'));

    const { userRouter: porUserRouter, adminRouter: porAdminRouter } = require('../../routes/proofOfResidencyRoutes');
    const { publicRouter: liabPublicRouter, adminRouter: liabAdminRouter } = require('../../routes/liabilityContractRoutes');
    app.use('/api/users/proof-of-residency', generalLimiter, porUserRouter);
    app.use('/api/admin/proof-of-residency', generalLimiter, porAdminRouter);
    app.use('/api/liability-contract', generalLimiter, liabPublicRouter);
    app.use('/api/admin/liability-contract', generalLimiter, liabAdminRouter);
    app.use('/api/admin/war-room', generalLimiter, require('../../routes/adminWarRoomRoutes'));
    app.use('/api/admin/susu', generalLimiter, require('../../routes/adminSusuRoutes'));
    app.use('/api/admin/rbac', generalLimiter, require('../../routes/adminRbacRoutes'));
    app.use('/api/admin/control-plane', generalLimiter, require('../../routes/adminControlPlaneRoutes'));
    app.use('/api/admin/control-plane', generalLimiter, require('../../routes/adminControlPlaneSummaryRoutes'));
    app.use('/api/admin/control-plane', generalLimiter, require('../../routes/adminControlPlaneExecutiveRoutes'));
    app.use('/api/admin/control-plane', generalLimiter, require('../../routes/adminReconciliationRoutes'));

    app.use('/api/marketplace', generalLimiter, require('../../routes/marketplaceRoutes'));
    mountBusinessOS(app, { businessMoneyLimiter, generalLimiter, tillLiveLimiter });
    // routes/developerRoutes.js (/api/developer: API keys and webhooks) is not
    // mounted. It checked only that the caller was signed in, never whose
    // business a key or webhook belonged to: any user could read every
    // business's webhook secrets and point any business's events at their
    // own URL. No client calls it. Mount it again only with the business
    // resolved from the caller (resolveBusinessActor) and a permission.
    app.use('/api/qr', generalLimiter, require('../../routes/qrRoutes'));
    app.use('/api/storefront/stickers/fluent-v1', generalLimiter, require('../../routes/studioStickerRoutes'));
    app.use('/api/storefront', generalLimiter, require('../../routes/storefrontCheckoutReadinessRoutes'));
    app.use('/api/storefront', generalLimiter, require('../../routes/storefrontCheckoutIntegrityRoutes'));
    app.use('/api/storefront', generalLimiter, require('../../routes/storefrontExperienceRoutes'));
    // Public discovery must precede the legacy storefront router.
    app.use('/api/storefront', generalLimiter, require('../../routes/storefrontDiscoverRoutes').router);
    // CAS-protected draft bootstrap must precede the legacy GET handler.
    app.use('/api/storefront', generalLimiter, require('../../routes/storefrontDraftBootstrapSafeRoutes'));
    // CAS-protected draft saves must precede the legacy draft handler.
    app.use('/api/storefront', generalLimiter, require('../../routes/storefrontSaveDraftSafeRoutes'));
    // CAS-protected draft mutations must precede the legacy handlers at the same paths.
    app.use('/api/storefront', generalLimiter, require('../../routes/storefrontDraftMutationRoutes'));
    app.use('/api/storefront', generalLimiter, require('../../routes/shopFulfilmentRoutes').publicRouter);
    app.use('/api/storefront', generalLimiter, require('../../routes/storefrontRoutes'));
    app.use('/api/azm-stake', generalLimiter, require('../../routes/azmStakeRoutes'));
    app.use('/api/admin/storefront', generalLimiter, require('../../routes/adminStorefrontRoutes'));
    app.use('/api/changelog', generalLimiter, require('../../routes/changelogRoutes'));

    const chatUploadExtended = require('../../routes/chatUploadRoutesExtended');
    app.use('/api/chat', chatUploadExtended);
    mountBusinessImageUpload(app, { generalLimiter });

    const { protect: protectVendorUpload } = require('../../middleware/authMiddleware');
    const vendorDocsUpload = chatUploadExtended.vendorDocsUpload;
    app.post('/api/vendor/upload-docs', protectVendorUpload, vendorDocsUpload.fields([{ name: 'idFront', maxCount: 1 }, { name: 'idBack', maxCount: 1 }, { name: 'selfie', maxCount: 1 }, { name: 'addressProof', maxCount: 1 }]), async (req, res) => {
        try {
            if (!req.files || Object.keys(req.files).length === 0) return res.status(400).json({ success: false, message: 'No files uploaded' });
            const { uploadToCloudinary } = require('../../services/cloudinaryService');
            const urls = {};
            for (const [field, files] of Object.entries(req.files)) if (files && files.length > 0) urls[field] = (await uploadToCloudinary(files[0], 'vendor-docs')).url;
            logger.info({ userId: req.user.id, keys: Object.keys(urls) }, 'Vendor: documents uploaded');
            return res.status(200).json({ success: true, urls });
        } catch (err) {
            logger.error({ err }, 'Vendor docs upload error');
            res.status(500).json({ success: false, message: 'Upload failed' });
        }
    });
}

/**
 * The Business OS requests that move money: they, and only they, carry the
 * business money limiter (10 a minute per person, in a bucket of its own, not
 * the person's wallet bucket). [method, path] as the routers declare them.
 */
const BUSINESS_OS_MONEY_ROUTES = Object.freeze([
    ['post', '/pos/order'],                // POS sale (routes/businessOSPosRoutes)
    ['post', '/pos/cash-sale'],            // POS sale, legacy cash alias
    ['post', '/pos/cash-close-tab'],       // dine-in tab paid in cash at the till
    ['post', '/hotel/stays/:reservationId/settle-cash'], // room bill paid in cash at the desk
    ['post', '/payroll/disburse'],         // pays staff from the owner's balance
    ['post', '/ewa/withdraw'],             // earned wage access, paid by the operator
    ['post', '/employees/my-ewa-request'], // earned wage access, asked by the worker
    ['post', '/orders/:id/refund'],        // refund through the order's escrow
    ['post', '/finance/payout'],           // payout request
    ['post', '/transit/trips/:id/cancel'], // gives held money back; notes what the operator owes of direct payments
    // Shop handover: completes the order (an escrow order's store side), and
    // the limiter also caps guesses at a customer's six-digit pickup code.
    ['post', '/shop/orders/handover'],
    ['post', '/shop/orders/:orderId/handover'],
]);

/**
 * /api/business: paying an invoice debits the payer's wallet, so it carries
 * the financial (wallet) limiter, as the other wallet payments do.
 */
const BUSINESS_MONEY_ROUTES = Object.freeze([
    ['post', '/invoices/:invoiceId/pay'],
]);

/**
 * /api/dine-in: paying a tab debits the customer's wallet (the financial
 * limiter). Finalizing a tab only totals the bill; reporting a default
 * cancels it; neither moves money.
 */
const DINE_IN_MONEY_ROUTES = Object.freeze([
    ['post', '/tabs/:tabId/pay'],
]);

/**
 * /api/shared-bills: paying a part of a bill, or the rest of it, debits the
 * payer's cedi wallet (the financial limiter). Splitting, saying who had a
 * line, asking a friend, declining and reading move no money.
 */
const SHARED_BILL_MONEY_ROUTES = Object.freeze([
    ['post', '/dine-in/:tabId/pay'],
    ['post', '/dine-in/:tabId/pay-rest'],
    ['post', '/requests/:requestId/pay'],
]);

/**
 * The limiters of a route refused for a testing business, as its own mount
 * applies them: [method, path under /api] → limiters.
 */
function limitersOfMoneyRoute({ generalLimiter, financialLimiter, businessMoneyLimiter }) {
    const lists = [
        ['/business-os', BUSINESS_OS_MONEY_ROUTES, businessMoneyLimiter],
        ['/business', BUSINESS_MONEY_ROUTES, financialLimiter],
        ['/dine-in', DINE_IN_MONEY_ROUTES, financialLimiter],
        ['/shared-bills', SHARED_BILL_MONEY_ROUTES, financialLimiter],
    ];
    return (method, path) => {
        if (path.startsWith('/escrow/')) return [financialLimiter];
        const extra = lists.filter(([prefix, routes]) => path.startsWith(`${prefix}/`)
            && routes.some(([m, p]) => m === method && prefix + p === path)).map(([, , limiter]) => limiter);
        return [generalLimiter, ...extra];
    };
}

/**
 * A router that applies `limiter` to the listed routes and passes every
 * request on to the routers mounted after it. Express matches the paths the
 * same way it matches them in the routers that serve them.
 */
function limitRoutes(limiter, routes) {
    const router = require('express').Router();
    for (const [method, path] of routes) router[method](path, limiter);
    return router;
}

/**
 * /api/auth requests that are password attempts: the login limiter (5 a
 * minute per address) is for these only.
 */
const AUTH_CREDENTIAL_ROUTES = Object.freeze([
    ['post', '/login'],
    ['post', '/register'],
    ['post', '/sso'],
    ['post', '/business-session/login'],
    ['post', '/business-session/sso'],
    ['post', '/admin-session/login'],
    ['post', '/password-reset'],
    ['post', '/password-reset/confirm'],
    ['post', '/pin-reset'],
    ['post', '/pin-reset/confirm'],
    ['post', '/pin-signin'],
    ['post', '/new-phone'],
    ['post', '/new-phone/confirm'],
    ['post', '/admin-session/sso'],
]);

/**
 * /api/security: starting a passkey sign-in (routes/securityRoutes). It needs
 * no sign-in, and its answer shows whether an email has a passkey. The
 * general limit is counted per person, so a sender attaching tokens of
 * several accounts would get 60 a minute per account; the login limiter
 * counts per address. Finishing a sign-in is not listed: it needs the
 * passkey's signed answer to a challenge, which cannot be guessed, and
 * counting it too would spend two of the address's 5 sign-ins on one.
 */
const PASSKEY_LOGIN_ROUTES = Object.freeze([
    ['post', '/webauthn/login/begin'],
]);

/**
 * /api/auth requests that carry a session, not a password: restoring a
 * portal session (each page load), refreshing the app's token, signing out,
 * and taking a known phone off the account (the phone's own secret).
 * The refresh token is the credential; they have their own limiter.
 */
const AUTH_SESSION_ROUTES = Object.freeze([
    ['post', '/refresh'],
    ['post', '/logout'],
    ['post', '/pin-signin/forget'],
    ['post', '/business-session'],
    ['post', '/business-session/logout'],
    ['post', '/admin-session'],
    ['post', '/admin-session/logout'],
]);

/**
 * /api/auth — one limiter per request, by what the request is: password
 * attempts the login limiter, session requests the session limiter, and the
 * rest (the account read, rates, platform config, push token) the general
 * limiter. Everything under /api/auth used to share the login limiter, so
 * the admin portal, which restores its session on every page load, signed
 * the admin out on the sixth load in a minute.
 */
function mountAuth(app, { authLimiter, sessionLimiter, generalLimiter }) {
    const tiers = require('express').Router();
    const done = (req, res, next) => next('router');
    for (const [method, path] of AUTH_CREDENTIAL_ROUTES) tiers[method](path, authLimiter, done);
    for (const [method, path] of AUTH_SESSION_ROUTES) tiers[method](path, sessionLimiter, done);
    tiers.use(generalLimiter);
    app.use('/api/auth', tiers, require('../../routes/authRoutes'));
}

/**
 * /api/business-os — the Business OS routers.
 *
 * The general limiter and the readiness gate run once, ahead of every router.
 * They used to be mounted beside each router, so they ran again for every
 * router a request fell through; and the money limiter sat on the whole
 * prefix, twice, so every portal read used two of a person's 10 money
 * requests a minute. The business money limiter applies to the routes that
 * move money (BUSINESS_OS_MONEY_ROUTES) and no others; it has its own
 * bucket, so a cashier's sales do not use up their own wallet's allowance.
 *
 * Canonical scoped Business OS financial/operational mutation handlers are
 * mounted before the legacy monolithic router during the cleanup migration.
 * r39/P1 — BOOT READINESS GATE: in production the whole money-bearing
 * /api/business-os surface fails closed (retryable 503) until the boot
 * overlay convergence flips businessOSReady. Never serve a request against
 * an unverified schema; the rest of the platform keeps serving.
 */
function mountBusinessOS(app, { businessMoneyLimiter, generalLimiter, tillLiveLimiter }) {
    if (typeof businessMoneyLimiter !== 'function') throw new Error('mountBusinessOS needs the business money limiter');
    if (typeof tillLiveLimiter !== 'function') throw new Error('mountBusinessOS needs the limiter of the live till');
    const { businessOSReadiness } = require('../../src/boot/businessOS');
    // Every item rung up is one request, so this has a limit of its own.
    app.use('/api/business-os/pos/live', tillLiveLimiter, businessOSReadiness, require('../../routes/tillLiveRoutes').tillRouter);
    app.use('/api/business-os', generalLimiter, businessOSReadiness, limitRoutes(businessMoneyLimiter, BUSINESS_OS_MONEY_ROUTES));
    app.use('/api/business-os', require('../../routes/businessOSFinanceRoutes'));
    app.use('/api/business-os', require('../../routes/businessOSInventoryRoutes'));
    app.use('/api/business-os', require('../../routes/businessOSPosRoutes'));
    app.use('/api/business-os', require('../../routes/tillLiveRoutes').salesRouter);
    app.use('/api/business-os', require('../../routes/shopFulfilmentRoutes').staffRouter);
    app.use('/api/business-os', require('../../routes/businessOSPresenceRoutes'));
    app.use('/api/business-os', require('../../routes/businessOSStayFolioRoutes'));
    app.use('/api/business-os', require('../../routes/businessOSHotelStaffRoutes'));
    app.use('/api/business-os', require('../../routes/businessOSProductPriceRoutes'));
    app.use('/api/business-os', require('../../routes/businessOSSubcategoryRoutes'));
    app.use('/api/business-os', require('../../routes/businessOSTeamChatRoutes'));
    app.use('/api/business-os', require('../../routes/businessOSRoutes'));
}

/**
 * POST /api/business/upload/image — the business picture upload (the app's
 * product photos, logo and KYB papers).
 *
 * Who may upload is decided BEFORE the file is read: product pictures need
 * someone who acts for a business (services/productMedia.js), an admin
 * looking in included. Logos and KYB papers stay open to any signed-in user,
 * because they are uploaded while a business is still being registered.
 * Pictures only: JPEG, PNG, WebP, GIF or HEIC; anything else (SVG included)
 * is refused with 415.
 */
function mountBusinessImageUpload(app, { generalLimiter }) {
    const logger = require('../../src/config/logger');
    const { protect } = require('../../middleware/authMiddleware');
    const { imageUpload } = require('../../routes/chatUploadRoutesExtended');
    const { requireProductPhotoUploader, isAllowedPhotoMime } = require('../../services/productMedia');
    app.post('/api/business/upload/image', generalLimiter, protect, requireProductPhotoUploader, imageUpload.single('file'), async (req, res) => {
        if (!req.file) return res.status(400).json({ success: false, message: 'No file uploaded' });
        if (!isAllowedPhotoMime(req.file.mimetype)) {
            return res.status(415).json({ success: false, message: 'Upload a JPEG, PNG, WebP, GIF or HEIC picture.' });
        }
        try {
            const folder = req.query.folder === 'logos' ? 'business/logos' : req.query.folder === 'kyb' ? 'business/kyb'
                : req.query.folder === 'vehicles' ? 'business/vehicles' : req.query.folder === 'rooms' ? 'business/rooms' : 'business/products';
            const { uploadToCloudinary } = require('../../services/cloudinaryService');
            const { measurePicture, rememberPicture } = require('../../services/pictureInfo');
            // A product picture's size and main colour are kept beside its
            // address (services/pictureInfo.js), so an app can lay it out
            // before it has loaded. Not knowing them never fails the upload.
            const isProduct = folder === 'business/products';
            const [stored, measured] = await Promise.all([
                uploadToCloudinary(req.file, folder), isProduct ? measurePicture(req.file.buffer) : null,
            ]);
            // What the bytes cannot tell us (HEIC), the picture store may know.
            const info = measured || { width: stored.width ?? null, height: stored.height ?? null, color: null };
            if (isProduct) await rememberPicture(req.app.get('prisma'), stored.url, info);
            res.status(200).json({
                success: true, url: stored.url, mimeType: req.file.mimetype, size: req.file.size, filename: req.file.originalname,
                ...(isProduct ? info : {}),
            });
        } catch (err) {
            logger.error({ err }, 'Business image upload error');
            res.status(500).json({ success: false, message: 'Upload failed' });
        }
    });
}

module.exports = {
    mountRoutes,
    mountAuth,
    mountBusinessOS,
    mountBusinessImageUpload,
    AUTH_CREDENTIAL_ROUTES,
    AUTH_SESSION_ROUTES,
    PASSKEY_LOGIN_ROUTES,
    BUSINESS_OS_MONEY_ROUTES,
    BUSINESS_MONEY_ROUTES,
    DINE_IN_MONEY_ROUTES,
    SHARED_BILL_MONEY_ROUTES,
    limitRoutes,
};
