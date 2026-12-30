'use strict';

// NOTE: prisma is passed as the first argument to render functions (req.app.get('prisma')).
const { randomUUID } = require('node:crypto');
const logger = require('../src/config/logger');
const { migrateLayout } = require('./storefrontSchemaMigration');
const storefrontService = require('./storefrontService');
const experienceBlueprintService = require('./experienceBlueprintService');
const { testingTag } = require('./testingBusiness');

// Redis cache for rendered layouts (falls back to in-memory if Redis unavailable)
let redisClient = null;
const memoryCache = new Map();
// Share a read only with visitors who observed the same cache miss.
const pendingRenders = new Map();
const CACHE_TTL = 200; // seconds
const MEMORY_LIMIT = 100;
const FALLBACK_TTL = 5; // seconds during a Redis outage
const FILL_TTL = 30; // seconds to finish a cold read

// Redis returns the existing JSON or a short-lived ticket to fill an empty
// key. Visitors on different workers see the same ticket until a publish
// deletes it. Expiry or eviction must also reject outstanding writes.
// Each hit takes one round trip and creates no extra key.
const READ_OR_RESERVE = `
local cached = redis.call('GET', KEYS[1])
if cached then return {cached, false} end
local ticket = redis.call('GET', KEYS[2])
if not ticket then
  ticket = ARGV[1]
  redis.call('SETEX', KEYS[2], ARGV[2], ticket)
end
return {false, ticket}
`;
const FILL_IF_CURRENT = `
if redis.call('GET', KEYS[2]) ~= ARGV[1] then return 0 end
redis.call('SETEX', KEYS[1], ARGV[2], ARGV[3])
redis.call('DEL', KEYS[2])
return 1
`;

// A Redis Cluster hash tag keeps the ticket in the original payload's slot.
function ticketKey(key) {
  return `{${key}}:fill`;
}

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
  const item = memoryCache.get(key);
  if (!item) return null;
  memoryCache.delete(key);
  if (item.expiresAt <= Date.now()) return null;
  memoryCache.set(key, item);
  return item.value;
}

function setMemoryCached(key, value, ttl) {
  memoryCache.delete(key);
  if (memoryCache.size >= MEMORY_LIMIT) memoryCache.delete(memoryCache.keys().next().value);
  const seconds = redisClient ? Math.min(ttl, FALLBACK_TTL) : ttl;
  memoryCache.set(key, { value, expiresAt: Date.now() + seconds * 1000 });
}

async function getCached(key) {
  // The shared client is lazy. Start it on demand without making the first
  // visitor wait for a cold network connection or a failed connection retry.
  if (redisClient?.status === 'wait') {
    redisClient.connect().catch(e => logger.warn('[StorefrontRender] Redis startup failed:', e.message));
  }
  if (isRedisReady(redisClient)) {
    try {
      const [json, ticket] = await redisClient.eval(
        READ_OR_RESERVE, 2, key, ticketKey(key), randomUUID(), FILL_TTL,
      );
      memoryCache.delete(key);
      return { value: json ? JSON.parse(json) : null, ticket };
    } catch (e) {
      logger.warn('[StorefrontRender] Redis cache read failed, using in-memory fallback:', e.message);
    }
  }
  return { value: getMemoryCached(key), ticket: null };
}

async function setCached(key, value, ttl, pending) {
  // A read started offline must never fill Redis on reconnection. A lost
  // ticket is a normal rejection, not a reason to cache the result locally.
  if (pending.ticket && isRedisReady(redisClient)) {
    try {
      await redisClient.eval(
        FILL_IF_CURRENT, 2, key, ticketKey(key), pending.ticket, ttl, JSON.stringify(value),
      );
      return;
    } catch (e) {
      logger.warn('[StorefrontRender] Redis cache write failed, using in-memory fallback:', e.message);
    }
  }
  if (pendingRenders.get(key) === pending) setMemoryCached(key, value, ttl);
}

async function invalidateCache(businessProfileId) {
  const key = getCacheKey(businessProfileId);
  pendingRenders.delete(key);
  memoryCache.delete(key);
  // A publish may be the first request, or Redis may be reconnecting.
  // Queue deletion through ioredis with the shared profile's bounded retries.
  if (redisClient) {
    try {
      await redisClient.del(key, ticketKey(key));
    } catch (e) {
      logger.warn('[StorefrontRender] Redis invalidation failed:', e.message);
    }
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
  const { value: cached, ticket } = await getCached(cacheKey);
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
  if (pending && pending.ticket === ticket) return pending.read;
  const snapshot = { ticket, read: readPublishedStorefront(prisma, businessProfileId) };
  pendingRenders.set(cacheKey, snapshot);
  try {
    const result = await snapshot.read;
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
  // Exposed for deterministic eviction and failure-path tests.
  _memoryCache: memoryCache,
};
