'use strict';

// NOTE: prisma is passed as the first argument to render functions (req.app.get('prisma')).
const logger = require('../src/config/logger');
const { migrateLayout } = require('./storefrontSchemaMigration');
const storefrontService = require('./storefrontService');
const experienceBlueprintService = require('./experienceBlueprintService');
const { testingTag } = require('./testingBusiness');

// Redis cache for rendered layouts (falls back to in-memory if Redis unavailable)
let redisClient = null;
const memoryCache = new Map();
// Concurrent visitors can share a snapshot until this process sees a publish
// or another invalidation. An older read must never repopulate the cache.
const pendingRenders = new Map();
const CACHE_TTL = 200; // seconds

// Shared cache connection (src/lib/redisConnection.js) — TLS verification is
// never disabled, and retry is bounded backoff rather than permanent surrender.
try {
  const { getRedis } = require('../src/lib/redisConnection');
  redisClient = getRedis('cache');
} catch (e) {
  logger.warn('[StorefrontRender] Redis not available, using in-memory cache');
}

function isRedisReady(client) {
  return client?.status === 'ready' || client?.status === 'connect';
}

function getCacheKey(businessProfileId) {
  return `storefront:render:${businessProfileId}`;
}

function getMemoryCached(key) {
  const memItem = memoryCache.get(key);
  if (memItem && memItem.expiresAt > Date.now()) return memItem.value;
  memoryCache.delete(key);
  return null;
}

function setMemoryCached(key, value, ttl) {
  memoryCache.set(key, { value, expiresAt: Date.now() + ttl * 1000 });
  if (memoryCache.size > 100) {
    const now = Date.now();
    for (const [k, v] of memoryCache) {
      if (v.expiresAt <= now) memoryCache.delete(k);
    }
  }
}

async function getCached(key) {
  if (isRedisReady(redisClient)) {
    try {
      const cached = await redisClient.get(key);
      if (cached) return JSON.parse(cached);
      return null;
    } catch (e) {
      logger.warn('[StorefrontRender] Redis cache read failed, using in-memory fallback:', e.message);
    }
  }
  return getMemoryCached(key);
}

async function setCached(key, value, ttl, snapshot) {
  if (isRedisReady(redisClient)) {
    try {
      await redisClient.setex(key, ttl, JSON.stringify(value));
      return;
    } catch (e) {
      logger.warn('[StorefrontRender] Redis cache write failed, using in-memory fallback:', e.message);
    }
  }
  // Redis can fail after a newer publish has already invalidated this read.
  if (!snapshot || pendingRenders.get(key) === snapshot) setMemoryCached(key, value, ttl);
}

async function invalidateCache(businessProfileId) {
  const key = getCacheKey(businessProfileId);
  pendingRenders.delete(key);
  memoryCache.delete(key);
  if (isRedisReady(redisClient)) {
    try { await redisClient.del(key); } catch (e) { /* ignore */ }
  }
}

/**
 * Read the retail escrow-protection capability from a business profile's
 * businessMeta JSON. Only the explicit boolean at this namespaced location
 * is authoritative.
 */
// On unless the store turned it off (businessService._escrowProtectionAvailable
// explains why): escrow is how a store order is paid from the wallet.
function _escrowProtectionAvailable(business) {
  if (!business || business.isTesting === true) return false;
  if (!business.businessMeta) return true;
  const meta = typeof business.businessMeta === 'string'
    ? (() => { try { return JSON.parse(business.businessMeta); } catch { return {}; } })()
    : business.businessMeta;
  return meta?.escrowProtection?.enabled !== false;
}

/**
 * The theme's colours with the owner's brand accent laid over `accent` when the
 * owner chose one. Never mutates the theme row; with no brand accent the theme's
 * own tokens go out untouched (no default colour is invented).
 */
function withBrandAccent(tokenSet, brandAccentColor) {
  if (!brandAccentColor) return tokenSet;
  return { ...(tokenSet || {}), accent: brandAccentColor };
}

/**
 * Render a storefront layout for public consumption.
 * Returns a single JSON object with the layout, theme tokens, widget catalog,
 * and the category-native experience blueprint.
 */
async function renderStorefront(prisma, businessProfileId) {
  const cacheKey = getCacheKey(businessProfileId);
  const cached = await getCached(cacheKey);
  // Another server version can fill the shared cache with a welcome that
  // this version does not support. Apply the same public read rules on hits.
  if (cached?.experience && (Object.hasOwn(cached.experience, 'welcome') || Object.hasOwn(cached.experience, 'welcomePlacement'))) {
    return {
      ...cached,
      experience: experienceBlueprintService.normalizeExperienceBlueprint(cached.experience, cached.business?.category),
    };
  }
  if (cached) return cached;

  const pending = pendingRenders.get(cacheKey);
  if (pending) return pending;
  const snapshot = readPublishedStorefront(prisma, businessProfileId);
  pendingRenders.set(cacheKey, snapshot);
  try {
    const result = await snapshot;
    if (result && pendingRenders.get(cacheKey) === snapshot) {
      await setCached(cacheKey, result, CACHE_TTL, snapshot);
    }
    return result;
  } finally {
    if (pendingRenders.get(cacheKey) === snapshot) pendingRenders.delete(cacheKey);
  }
}

async function readPublishedStorefront(prisma, businessProfileId) {
  const layout = await prisma.businessStorefrontLayout.findUnique({
    where: { businessProfileId_status: { businessProfileId, status: 'PUBLISHED' } },
    include: { theme: true },
  });

  // Check if storefront is disabled
  const business = await prisma.businessProfile.findUnique({
    where: { id: businessProfileId },
    select: {
      bizId: true,
      storefrontDisabled: true,
      isSuspended: true,
      businessName: true, isTesting: true,
      category: true,
      logoUrl: true,
      coverPhotoUrl: true,
      brandAccentColor: true,
      brandNeutralColor: true,
      averageRating: true,
      phoneNumber: true,
      businessMeta: true,
    },
  });

  if (!layout || !business || business.storefrontDisabled || business.isSuspended) {
    return null;
  }

  // Migrate layout to current schema version
  let migratedLayout = migrateLayout(layout.layoutJson);
  let themeOverride = null;

  // PHASE 8: Defensive stake check — if the owner's stake has lapsed
  // post-publish, downgrade premium widgets to free equivalents.
  const themeKey = layout.theme?.key || null;
  try {
    const eligibility = await storefrontService.validateNitroEligibility(prisma, businessProfileId, migratedLayout, themeKey);
    if (!eligibility.eligible) {
      const { layoutJson: downgradedLayout, downgraded } = storefrontService.downgradePremiumWidgets(migratedLayout);
      migratedLayout = downgradedLayout;
      // Also downgrade the theme to a free theme if needed
      if (eligibility.violations.some(v => v.type === 'theme')) {
        const freeTheme = await prisma.businessStorefrontTheme.findFirst({
          where: { key: 'classic_light', isActive: true },
        });
        if (freeTheme) {
          themeOverride = freeTheme;
        }
      }
      // Track the downgrade event
      await prisma.storefrontAnalyticsEvent.create({
        data: {
          businessProfileId,
          eventType: 'nitro_auto_downgrade',
          metadata: { downgraded, tier: eligibility.tier, stakedBalance: eligibility.stakedBalance },
        },
      }).catch(() => {});
    }
  } catch (e) {
    // Non-blocking: if stake check fails, render the layout as-is
    logger.warn('[StorefrontRender] Stake check error:', e.message);
  }

  // Merge widget defaultProps into tile props
  const widgetTypes = [...new Set(migratedLayout.tiles.map(t => t.widgetType))];
  const widgets = await prisma.businessStorefrontWidgetCatalog.findMany({
    where: { widgetType: { in: widgetTypes } },
  });

  const widgetMap = new Map(widgets.map(w => [w.widgetType, w]));

  const tilesWithDefaults = migratedLayout.tiles.map(tile => {
    const widget = widgetMap.get(tile.widgetType);
    const defaultProps = widget?.defaultProps || {};
    return {
      ...tile,
      props: { ...defaultProps, ...tile.props },
    };
  });

  // Experience is part of the published layout snapshot. Business metadata
  // may contain an unsaved editor state and must never change the public render.
  const publishedExperience = experienceBlueprintService.normalizeExperienceBlueprint(
    migratedLayout.experience,
    business.category,
  );

  const result = {
    business: {
      bizId: business.bizId,
      name: business.businessName,
      ...testingTag(business),
      category: business.category,
      logoUrl: business.logoUrl,
      coverPhotoUrl: business.coverPhotoUrl || null,
      // The owner's brand kit colours; null when never chosen (no default).
      brandAccentColor: business.brandAccentColor || null,
      brandNeutralColor: business.brandNeutralColor || null,
      averageRating: business.averageRating != null ? Number(business.averageRating) : null,
      phoneNumber: business.phoneNumber || null,
      escrowProtectionAvailable: _escrowProtectionAvailable(business),
    },
    experience: publishedExperience,
    theme: themeOverride ? {
      id: themeOverride.id,
      key: themeOverride.key,
      name: themeOverride.name,
      tokenSet: withBrandAccent(themeOverride.tokenSet, business.brandAccentColor),
      typography: themeOverride.typography,
      borderRadius: themeOverride.borderRadius,
      spacingScale: themeOverride.spacingScale,
    } : {
      id: layout.theme.id,
      key: layout.theme.key,
      name: layout.theme.name,
      tokenSet: withBrandAccent(layout.theme.tokenSet, business.brandAccentColor),
      typography: layout.theme.typography,
      borderRadius: layout.theme.borderRadius,
      spacingScale: layout.theme.spacingScale,
    },
    layout: {
      schemaVersion: migratedLayout.schemaVersion,
      gridColumns: migratedLayout.gridColumns,
      tiles: tilesWithDefaults,
    },
    publishedAt: layout.publishedAt,
  };

  return result;
}

/**
 * Get public theme data for web ordering integration.
 */
async function getPublicTheme(prisma, businessProfileId) {
  const layout = await prisma.businessStorefrontLayout.findUnique({
    where: { businessProfileId_status: { businessProfileId, status: 'PUBLISHED' } },
    include: { theme: true },
  });

  if (!layout) {
    const defaultTheme = await prisma.businessStorefrontTheme.findFirst({
      where: { key: 'classic_light', isActive: true },
    });
    return {
      accent: defaultTheme?.tokenSet?.accent || '#6C4FD1',
      themeName: defaultTheme?.name || 'Classic',
      hasPublishedLayout: false,
    };
  }

  return {
    accent: layout.theme.tokenSet?.accent || '#6C4FD1',
    themeName: layout.theme.name,
    hasPublishedLayout: true,
    layoutJson: layout.layoutJson,
  };
}

module.exports = {
  renderStorefront,
  getPublicTheme,
  invalidateCache,
  _escrowProtectionAvailable,
  isRedisReady,
  // Internal cache helpers are exported for deterministic failure-path tests.
  _getCached: getCached,
  _setCached: setCached,
  _memoryCache: memoryCache,
};
