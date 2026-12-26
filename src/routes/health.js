// src/routes/health.js
// =============================================================================
// Extracted from server.js — the /health endpoint and the admin Susu release
// trigger. These were inline in server.js (~120 lines) and are now a clean,
// testable module.
//
// What anybody may read is short: whether the server answers, its version, and
// the oldest app version still welcome. How it runs inside (its workers, its
// counts, its last release) is for administrators, at
// GET /api/admin/system-health/details.
//
// Exposed: mountHealthRoutes(app, deps)
//   deps: { prisma, workerStatus, redisStatusRef, APP_VERSION, IS_PRODUCTION }
// ============================================================================

const logger = require('../config/logger');
const { protect, adminOnly } = require('../../middleware/authMiddleware');
const { requireEffectivePermission } = require('../../middleware/requireEffectivePermission');
const { REAL_BUSINESS, OF_REAL_BUSINESS } = require('../../services/testingBusiness');

/**
 * Mounts the health pages and POST /api/admin/susu/release onto the Express app.
 *
 * @param {import('express').Express} app
 * @param {{
 *   prisma: import('@prisma/client').PrismaClient,
 *   workerStatus: Record<string, string>,
 *   redisStatusRef: () => string,
 *   APP_VERSION: string,
 *   IS_PRODUCTION: boolean
 * }} deps
 */
function mountHealthRoutes(app, { prisma, workerStatus, redisStatusRef, APP_VERSION, IS_PRODUCTION }) {
  // GET /healthz — LIVENESS only. Never touches a dependency: a process that
  // can answer this is alive even while the database is down, so an orchestrator
  // restarts a wedged process instead of flapping on a database blip.
  app.get('/healthz', (req, res) => {
    res.status(200).json({ status: 'ok', version: APP_VERSION });
  });

  // GET /readyz — READINESS. The database is the readiness gate. Redis is
  // reported and gates readiness only when REDIS_REQUIRED=1 (see
  // docs/DEPLOYMENT_PREREQUISITES.md); a deployment that treats Redis as
  // optional must not lose the whole fleet to a cache outage.
  app.get('/readyz', async (req, res) => {
    const checks = {
      database: 'unknown',
      redis: redisStatusRef ? redisStatusRef() : 'not_configured',
    };
    try {
      await prisma.$queryRaw`SELECT 1`;
      checks.database = 'connected';
    } catch (_) {
      checks.database = 'unavailable';
    }
    const redisRequired = String(process.env.REDIS_REQUIRED || '').toLowerCase() === '1';
    const redisOk = ['connected', 'ready', 'not_configured'].includes(String(checks.redis).toLowerCase());
    const ready = checks.database === 'connected' && (!redisRequired || redisOk);
    res.status(ready ? 200 : 503).json({
      status: ready ? 'ready' : 'not_ready',
      checks,
      version: APP_VERSION,
    });
  });

  // GET /health — the database answers, and which app versions are welcome.
  // The app reads `versionGate` before anybody signs in.
  app.get('/health', async (req, res) => {
    try {
      await prisma.$queryRaw`SELECT 1`;
    } catch (err) {
      return res.status(503).json({
        status: 'unhealthy',
        timestamp: new Date().toISOString(),
        version: APP_VERSION,
        database: 'disconnected',
        error: IS_PRODUCTION ? 'Service unavailable' : err.message,
      });
    }

    let versionGate = null;
    try {
      const settings = await prisma.globalSettings.findUnique({
        where: { id: 1 },
        select: { minAppVersion: true, forceUpdateUrl: true, updateMessage: true },
      });
      if (settings) {
        versionGate = {
          minVersion: settings.minAppVersion,
          updateUrl: settings.forceUpdateUrl,
          message: settings.updateMessage,
        };
      }
    } catch (_) { /* non-fatal */ }

    return res.status(200).json({
      status: 'healthy',
      timestamp: new Date().toISOString(),
      version: APP_VERSION,
      database: 'connected',
      versionGate,
    });
  });

  // GET /api/admin/system-health/details — how the server runs inside. Each
  // block is guarded on its own: one that cannot be read is null.
  app.get('/api/admin/system-health/details', protect, adminOnly, requireEffectivePermission('system.view'), async (req, res) => {
    let escrowSystem = null;
    try {
      const startOfToday = new Date();
      startOfToday.setHours(0, 0, 0, 0);
      const [activeEscrows, disputedEscrows, expiredToday] = await Promise.all([
        prisma.smartEscrow.count({ where: { status: { in: ['FUNDED', 'IN_PROGRESS', 'PENDING_SETTLEMENT'] } } }),
        prisma.smartEscrow.count({ where: { status: { in: ['DISPUTED', 'ADMIN_REVIEW'] } } }),
        prisma.smartEscrow.count({ where: { status: 'EXPIRED', updatedAt: { gte: startOfToday } } }),
      ]);
      escrowSystem = { activeEscrows, disputedEscrows, expiredToday };
    } catch (_) { /* non-fatal */ }

    let businessSystem = null;
    try {
      const [totalBusinesses, verifiedBusinesses, pendingKyb, activeOrders] = await Promise.all([
        prisma.businessProfile.count({ where: { ...REAL_BUSINESS } }),
        prisma.businessProfile.count({ where: { kybStatus: 'VERIFIED' } }),
        prisma.businessProfile.count({ where: { kybStatus: 'PENDING', ...REAL_BUSINESS } }),
        prisma.businessOrder.count({ where: { status: { in: ['PAID', 'DELIVERED'] }, ...OF_REAL_BUSINESS } }),
      ]);
      businessSystem = { totalBusinesses, verifiedBusinesses, pendingKyb, activeOrders };
    } catch (_) { /* non-fatal */ }

    const read = (what, otherwise) => {
      try { return what() ?? otherwise; } catch (_) { return otherwise; }
    };

    res.status(200).json({
      success: true,
      data: {
        timestamp: new Date().toISOString(),
        version: APP_VERSION,
        uptime: process.uptime(),
        redis: redisStatusRef(),
        scheduler: read(() => app.get('scheduler').getMode(), 'unknown'),
        workers: workerStatus,
        escrowSystem,
        businessSystem,
        susu: {
          treasuryCached: !!app.get('azamanTreasuryUserId'),
          release: read(() => require('../../infra/autoRelease').releaseStatus, null),
        },
        sockets: read(() => app.get('socketio').sockets.sockets.size, null),
      },
    });
  });

  // POST /api/admin/susu/release — manual one-time Susu release trigger.
  // Lets whoever may change the platform run the idempotent migrate + seed on
  // demand without dashboard Shell access. Safe to call repeatedly.
  app.post('/api/admin/susu/release', protect, adminOnly, requireEffectivePermission('platform.settings'), async (req, res) => {
    try {
      const { autoRelease } = require('../../infra/autoRelease');
      const status = await autoRelease(prisma, { force: true });
      // Re-resolve the treasury cache immediately so Susu comes online
      // without waiting for the 60s retry tick.
      try {
        const treasury = await prisma.user.findUnique({
          where: { username: 'azaman-treasury' },
          select: { id: true },
        });
        if (treasury) app.set('azamanTreasuryUserId', treasury.id);
      } catch (_) { /* non-fatal */ }
      res.status(200).json({
        success: true,
        data: { release: status, treasuryCached: !!app.get('azamanTreasuryUserId') },
      });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  });
}

module.exports = { mountHealthRoutes };
