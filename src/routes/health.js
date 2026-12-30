// src/routes/health.js
// =============================================================================
// Extracted from server.js — the /health endpoint and the admin Susu release
// trigger. These were inline in server.js (~120 lines) and are now a clean,
// testable module.
//
// Public probes report only status. The app reads its update policy separately
// before sign-in. Operational details are for administrators at
// GET /api/admin/system-health/details.
//
// Exposed: mountHealthRoutes(app, deps)
//   deps: { prisma, workerStatus, redisStatusRef, APP_VERSION }
// ============================================================================

const { protect, adminOnly } = require('../../middleware/authMiddleware');
const { requireEffectivePermission } = require('../../middleware/requireEffectivePermission');
const { REAL_BUSINESS, OF_REAL_BUSINESS } = require('../../services/testingBusiness');

async function readVersionGate(prisma) {
  const settings = await prisma.globalSettings.findUnique({
    where: { id: 1 },
    select: { minAppVersion: true, forceUpdateUrl: true, updateMessage: true },
  });
  if (!settings) return null;
  return {
    minVersion: settings.minAppVersion,
    updateUrl: settings.forceUpdateUrl,
    message: settings.updateMessage,
  };
}

/**
 * Mounts the health pages and POST /api/admin/susu/release onto the Express app.
 *
 * @param {import('express').Express} app
 * @param {{
 *   prisma: import('@prisma/client').PrismaClient,
 *   workerStatus: Record<string, string>,
 *   redisStatusRef: () => string,
 *   APP_VERSION: string
 * }} deps
 */
function mountHealthRoutes(app, { prisma, workerStatus, redisStatusRef, APP_VERSION }) {
  app.get('/.well-known/security.txt', (req, res) => {
    res.type('text/plain').send('Contact: mailto:pyprophunt@gmail.com\nExpires: 2027-11-30T00:00:00Z\n');
  });

  // GET /healthz — LIVENESS only. Never touches a dependency: a process that
  // can answer this is alive even while the database is down, so an orchestrator
  // restarts a wedged process instead of flapping on a database blip.
  app.get('/healthz', (req, res) => {
    res.status(200).json({ status: 'ok' });
  });

  // GET /readyz — READINESS. The database is the readiness gate. Redis
  // gates readiness only when REDIS_REQUIRED=1 (see
  // docs/DEPLOYMENT_PREREQUISITES.md); a deployment that treats Redis as
  // optional must not lose the whole fleet to a cache outage.
  app.get('/readyz', async (req, res) => {
    try {
      await prisma.$queryRaw`SELECT 1`;
    } catch (_) {
      return res.status(503).json({ status: 'not_ready' });
    }
    const ready = process.env.REDIS_REQUIRED !== '1' ||
      ['connected', 'ready'].includes(redisStatusRef?.());
    return res.status(ready ? 200 : 503).json({ status: ready ? 'ready' : 'not_ready' });
  });

  app.get('/app-version', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      return res.json({ versionGate: await readVersionGate(prisma) });
    } catch (_) {
      return res.status(503).json({ versionGate: null });
    }
  });

  // Older clients read the app update policy here. The compatibility switch
  // is opt-in and a policy lookup failure must never fail the health probe.
  app.get('/health', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      await prisma.$queryRaw`SELECT 1`;
    } catch (_) {
      return res.status(503).json({ status: 'unhealthy' });
    }

    const body = { status: 'healthy' };
    if (process.env.LEGACY_HEALTH_VERSION_GATE === 'true') {
      body.versionGate = await readVersionGate(prisma).catch(() => null);
    }
    return res.status(200).json(body);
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
