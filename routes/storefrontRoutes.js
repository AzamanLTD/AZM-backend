'use strict';

// =============================================================================
// AZAMAN — Storefront SDUI Routes
// Mounted at /api/storefront
//
// 14 endpoints: themes, widgets, templates (public) + draft CRUD, publish,
// history, revert, apply-template, eligibility, analytics, render (mixed)
// =============================================================================

const logger = require('../src/config/logger');
const { Prisma } = require('@prisma/client');
const router = require('express').Router();
const { protect } = require('../middleware/authMiddleware');
const { protectActive } = require('../middleware/banGuardMiddleware');
const { requirePermission } = require('../middleware/requirePermission');
const multer = require('multer');
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });
const storefrontService = require('../services/storefrontService');
const { excludingTillOrders } = require('../src/lib/tillOrder');
const { newBillNumber } = require('../services/billNumber');
const storefrontPublishSafeService = require('../services/storefrontPublishSafeService');
const renderService = require('../services/storefrontRenderService');
// Shared GHS price authority (final acceptance follow-up 2026-10-19): the
// customer-facing storefront catalogue is a product read surface — it carries
// the SAME authoritative priceGhs contract as every other product read
// (business-detail route, product rails): the exact 2dp GHS string of the
// eligible current BusinessPrice row, or null. priceUsdc remains the payable
// rail amount, byte-identical — never converted, never a substitute listing
// price.
const priceService = require('../services/businessPriceService');
const shopShelves = require('../services/shopShelvesService');
const {
  checkoutFingerprint,
  stableJson,
  orderFingerprint,
  findExistingByScopedKey,
  isExactReplay,
} = require('../utils/storefrontOrderIdentity');
const { saveDraftSchema, applyTemplateSchema, revertSchema } = require('../services/validation/storefrontSchemas');
const { selectionChangesPrice } = require('../services/storefrontProductConfigurationService');
const {
  priceConfiguredLine,
  priceConfiguredGhsLine,
  stockShortfalls,
  insufficientStockFromError,
  insufficientStockResponse,
  selectionOf,
} = require('../services/storefrontCheckoutLines');
const { shelfVisibleWhere, publicStockFields, restockFor } = require('../services/productStockDisplay');
const itemHold = require('../services/itemHold');
const promotions = require('../services/promotionService');
const { withOffers } = require('../services/productOffers');
const basket = require('../services/basketService');
const cartOffers = require('../services/cartOffers');

const shopFulfilment = require('../services/shopFulfilmentService');
const { branchForOrder } = require('../services/shopOrderBranch');
const orderNotices = require('../services/shopOrderNotices');
// The menu check repeated inside the order's own transaction, on locked rows.
const { findOrderRefusalLocked, sendOrderRefusal, OrderAvailabilityError } = require('../services/menuAvailabilityService');
const { testingTag } = require('../services/testingBusiness');


// §r42 storefront durable identity (docs/retail-checkout-integrity.md).
// The identity boundary mounted upstream scopes the client key to
// (business, customer, key); these helpers keep the legacy handlers
// composite-safe and fingerprint-aware even if reached without it: the
// lookup is ALWAYS scoped to the authenticated customer + business, and a
// convergence/replay is exact ONLY when the persisted request fingerprint
// matches THIS request — any material difference fails closed with 409.
function storefrontReplayOrConflict(res, existing, requestHash) {
  if (isExactReplay(existing, requestHash)) {
    const { idempotencyRequestHash, ...order } = existing;
    return res.status(200).json({ success: true, data: { order, idempotent: true } });
  }
  return res.status(409).json({
    success: false,
    message: 'This order idempotency key was already used for a different request.',
  });
}

function wrap(handler) {
  return async (req, res) => {
    try {
      await handler(req, res);
    } catch (err) {
      logger.error({ err: err }, '[Storefront]');
      res.status(400).json({ success: false, message: err.message });
    }
  };
}

// ── PUBLIC endpoints (no auth) ──────────────────────────────────────────────

// GET /api/storefront/themes — list all active themes
router.get('/themes', wrap(async (req, res) => {
  const prisma = req.app.get('prisma');
  const themes = await storefrontService.listThemes(prisma, req.query.category);
  res.json({ success: true, data: themes });
}));

// GET /api/storefront/widgets — list all active widgets
router.get('/widgets', wrap(async (req, res) => {
  const prisma = req.app.get('prisma');
  const widgets = await storefrontService.listWidgets(prisma, req.query.category);
  res.json({ success: true, data: widgets });
}));

// GET /api/storefront/templates — list all active layout templates
router.get('/templates', wrap(async (req, res) => {
  const prisma = req.app.get('prisma');
  const templates = await storefrontService.listTemplates(prisma, req.query.category);
  res.json({ success: true, data: templates });
}));

// GET /api/storefront/:businessProfileId/render — public render endpoint (cached)

// GET /api/storefront/discover — browse businesses with published storefronts
// Public endpoint. Supports search, category filter, pagination.
router.get('/discover', wrap(async (req, res) => {
  const prisma = req.app.get('prisma');
  const { q, category, limit = 20, offset = 0 } = req.query;
  const take = Math.min(Math.max(parseInt(limit, 10) || 20, 1), 50);
  const skip = Math.max(parseInt(offset, 10) || 0, 0);

  // Find businesses that have a PUBLISHED storefront layout and are not suspended
  const where = {
    status: 'PUBLISHED',
    businessProfile: {
      isSuspended: false,
      isPausedByOwner: false,
      ...(category ? { businessProfile: { category } } : {}),
    },
  };

  // If search query provided, filter by business name (case-insensitive)
  if (q && q.trim()) {
    where.businessProfile = {
      ...where.businessProfile,
      businessName: { contains: q.trim(), mode: 'insensitive' },
    };
  }

  const [layouts, total] = await Promise.all([
    prisma.businessStorefrontLayout.findMany({
      where,
      include: {
        businessProfile: {
          select: {
            id: true,
            bizId: true,
            businessName: true, isTesting: true,
            category: true,
            logoUrl: true,
            coverPhotoUrl: true,
            brandAccentColor: true,
            brandNeutralColor: true,
            averageRating: true,
            reviewCount: true,
            description: true,
            address: true,
            phoneNumber: true,
          },
        },
        theme: { select: { key: true, name: true, tokenSet: true } },
      },
      // Testing businesses come after every real one.
      orderBy: [{ businessProfile: { isTesting: 'asc' } }, { publishedAt: 'desc' }],
      take,
      skip,
    }),
    prisma.businessStorefrontLayout.count({ where }),
  ]);

  const results = layouts.map(l => ({
    businessProfileId: l.businessProfileId,
    business: l.businessProfile,
    theme: { key: l.theme.key, name: l.theme.name, accent: l.theme.tokenSet?.accent || '#6C4FD1' },
    publishedAt: l.publishedAt,
    tileCount: l.layoutJson?.tiles?.length || 0,
  }));

  res.json({ success: true, data: { results, total, hasMore: skip + take < total } });
}));

// GET /api/storefront/:businessProfileId/products — public product listing for storefront ordering
router.get('/:businessProfileId/products', wrap(async (req, res) => {
  const prisma = req.app.get('prisma');
  const { businessProfileId } = req.params;
  const { category, limit = 50 } = req.query;
  const take = Math.min(Math.max(parseInt(limit, 10) || 50, 1), 100);

  // Verify the business exists and has a published storefront
  const [business, hasStorefront] = await Promise.all([
    prisma.businessProfile.findUnique({
      where: { id: businessProfileId },
      select: { id: true, businessName: true, isTesting: true, isSuspended: true, isPausedByOwner: true, category: true, isPubliclyDiscoverable: true, storefrontDisabled: true },
    }),
    prisma.businessStorefrontLayout.findUnique({
      where: { businessProfileId_status: { businessProfileId, status: 'PUBLISHED' } },
      select: { id: true, publishedAt: true },
    }),
  ]);

  if (!business || business.isSuspended) {
    return res.status(404).json({ success: false, message: 'Business not found.' });
  }

  // Return active products even if no published storefront (for ordering)
  const listing = {
    where: {
      businessProfileId,
      isActive: true,
      isAvailable: true,
      // A tracked product at zero stays listed (soldOut) unless the owner set
      // it to HIDE (services/productStockDisplay).
      AND: [shelfVisibleWhere()],
      ...(category ? { category } : {}),
    },
    select: {
      id: true,
      name: true,
      description: true,
      priceUsdc: true,
      imageUrls: true,
      category: true,
      tags: true,
      preparationMins: true,
      calorieCount: true,
      variants: true,
      modifierGroups: true,
      slug: true,
      stockQty: true,
      sizeStock: true,
      isAvailable: true,
    },
    orderBy: [{ catalogSectionId: 'asc' }, { name: 'asc' }],
  };
  // soldOut, stockState ("only 2 left"), restock ("back soon"):
  // services/productStockDisplay.publicStockFields.
  const products = await prisma.businessProduct.findMany({ ...listing, take });
  const pageSize = products.length;
  // A shared collection must be matched to the current publication, even
  // when the presentation cache is still serving the previous revision.
  let publishedAt = hasStorefront?.publishedAt ?? null;
  // Only a full default page can be missing picks because of pagination.
  // Keep these separate so ordinary clients keep their existing page size.
  if (hasStorefront && pageSize === take && req.query.limit === undefined && !category) {
    const published = await prisma.businessStorefrontLayout.findUnique({
      where: { businessProfileId_status: { businessProfileId, status: 'PUBLISHED' } },
      select: { id: true, publishedAt: true, layoutJson: true },
    });
    if (published?.id !== hasStorefront.id || +published?.publishedAt !== +publishedAt) publishedAt = null;
    const tiles = published?.layoutJson?.tiles;
    const present = new Set(products.map(p => p.id));
    const missing = new Set();
    const sections = published?.layoutJson?.experience?.sections;
    if (require('../services/storefrontSections').validSections(sections)) {
      for (const art of sections.categoryArt || []) {
        if (!present.has(art.productId)) missing.add(art.productId);
      }
      for (const block of sections.blocks) {
        if (block.kind === 'feature' && !present.has(block.productId)) missing.add(block.productId);
      }
    }
    for (const tile of Array.isArray(tiles) ? tiles : []) {
      if (tile?.widgetType !== 'product_grid' || !Array.isArray(tile.props?.productIds)) continue;
      const picks = new Set();
      for (const id of tile.props.productIds) {
        if (typeof id !== 'string' || !id || id.length > 128) continue;
        picks.add(id);
        if (!present.has(id)) missing.add(id);
        if (picks.size >= 12 || missing.size >= 50) break;
      }
      if (missing.size >= 50) break;
    }
    if (missing.size) {
      const rows = await prisma.businessProduct.findMany({
        ...listing,
        where: { ...listing.where, id: { in: [...missing] } },
        take: missing.size,
      });
      products.push(...rows);
    }
  }
  const restock = await restockFor(prisma, products, req.app.get('logger'));
  for (const p of products) Object.assign(p, publicStockFields(p, restock));

  // Authoritative GHS listing price per product — the same shared resolver
  // and serialization as the business-detail route (priceService is the
  // single eligibility authority; per-identity fail closed to null).
  const resolvedGhs = await priceService.resolveEffectiveGhsPrices(
    prisma,
    products.map((p) => p.id),
  );

  const rows = products.map(p => ({
    ...p,
    // Said as stockBySize, without the exact figures.
    sizeStock: undefined,
    // null for a product priced only in cedis, never 0.
    priceUsdc: p.priceUsdc === null || p.priceUsdc === undefined ? null : Number(p.priceUsdc),
    imageUrls: p.imageUrls || [],
    priceGhs: (() => {
      const row = resolvedGhs.get(p.id);
      return row
        ? priceService.pesewasToGhsString(priceService.toPesewas(row.amountExact))
        : null;
    })(),
  }));
  // offer: was, now, until when (services/productOffers).
  await withOffers(prisma, rows, businessProfileId);
  res.json({
    success: true,
    data: {
      business: { id: business.id, name: business.businessName, category: business.category, isPausedByOwner: business.isPausedByOwner,
        isPubliclyDiscoverable: business.isPubliclyDiscoverable, storefrontDisabled: business.storefrontDisabled,
        ...testingTag(business) },
      hasStorefront: !!hasStorefront,
      ...(publishedAt ? { publishedAt } : {}),
      products: rows.slice(0, pageSize),
      ...(rows.length > pageSize ? { collectionProducts: rows.slice(pageSize) } : {}),
    },
  });
}));

// GET /api/storefront/:businessProfileId/shelves?perShelf=12 — the store page
// as shelves: one per active catalogue section in the merchant's order, the
// featured one first, then "More" for products no section holds. Live cedi
// prices, stock and cut-outs (services/shopShelvesService).
router.get('/:businessProfileId/shelves', wrap(async (req, res) => {
  const data = await shopShelves.shelves(req.app.get('prisma'), {
    businessProfileId: req.params.businessProfileId,
    perShelf: req.query.perShelf,
    logger: req.app.get('logger'),
  });
  if (!data) return res.status(404).json({ success: false, code: 'BUSINESS_NOT_FOUND', message: 'Business not found.' });
  return res.json({ success: true, data });
}));

// GET /api/storefront/:businessProfileId/shelves/:sectionId — one shelf as a
// full wall: q, colour, size, minGhs, maxGhs, inStock, sort
// (popular | price_asc | price_desc | newest), offset, limit. "more" is the
// shelf of products no section holds.
router.get('/:businessProfileId/shelves/:sectionId', wrap(async (req, res) => {
  const out = await shopShelves.sectionWall(req.app.get('prisma'), {
    businessProfileId: req.params.businessProfileId,
    sectionId: req.params.sectionId,
    query: req.query,
    logger: req.app.get('logger'),
  });
  if (out.status !== 200) return res.status(out.status).json({ success: false, code: out.code, message: out.message });
  return res.json(out.body);
}));

function changedCartOffer() {
  return new basket.BasketError(409, 'CART_OFFER_CHANGED', 'That store price no longer applies. Review your cart again.');
}

// A private quote replaces the entire discount, never the regular line
// prices. Only expose a price that beats the customer’s automatic offers.
async function basketWithCartOffer(prisma, { businessProfileId, customerId, answer, cartOfferId }) {
  const accepted = cartOfferId != null;
  if (!answer.canOrder || answer.code != null) {
    if (accepted) throw changedCartOffer();
    return answer;
  }
  const offer = await cartOffers.findCartOffer(prisma, {
    businessProfileId, customerId, lines: answer.lines, subtotalGhs: answer.subtotalGhs,
  });
  const amount = offer && new Prisma.Decimal(offer.offeredTotalGhs);
  if (!offer || !amount.gt(0) || !amount.lt(answer.totalGhs) || (accepted && offer.id !== cartOfferId)) {
    if (accepted) throw changedCartOffer();
    return answer;
  }
  const cartOffer = { id: offer.id, offeredTotalGhs: amount.toFixed(2), expiresAt: offer.expiresAt, accepted };
  if (!accepted) return { ...answer, cartOffer };
  return {
    ...answer,
    lines: answer.lines.map(line => ({
      ...line, nowGhs: null, offer: null, lineGhs: new Prisma.Decimal(line.unitGhs).times(line.quantity).toFixed(2),
    })),
    cartOffer, offers: [], quantityDeal: null,
    totalGhs: amount.toFixed(2),
    discountGhs: new Prisma.Decimal(answer.subtotalGhs).minus(amount).toFixed(2),
  };
}

// POST /api/storefront/:businessProfileId/basket { items, promotionCode? } —
// what the basket costs before it is ordered: prices, offers, a code, and what
// is wrong with a line (services/basketService). Writes nothing.
router.post('/:businessProfileId/basket', protect, protectActive, wrap(async (req, res) => {
  try {
    const { items, promotionCode, cartOfferId } = req.body || {};
    const prisma = req.app.get('prisma');
    const scope = { businessProfileId: req.params.businessProfileId, customerId: req.user.id };
    const answer = await basket.priceBasket(prisma, { ...scope, items, promotionCode });
    const reviewed = await basketWithCartOffer(prisma, { ...scope, answer, cartOfferId });
    return res.json({ success: true, basket: reviewed });
  } catch (err) {
    if (!(err instanceof basket.BasketError)) throw err;
    return res.status(err.status).json({ success: false, code: err.code, message: err.message });
  }
}));

router.get('/:businessProfileId/render', wrap(async (req, res) => {
  const prisma = req.app.get('prisma');
  const rendered = await renderService.renderStorefront(prisma, req.params.businessProfileId);
  if (!rendered) return res.status(404).json({ success: false, message: 'Storefront not available.' });
  res.json({ success: true, data: rendered });
}));

// GET /api/storefront/:businessProfileId/theme — public theme for web ordering
router.get('/:businessProfileId/theme', wrap(async (req, res) => {
  const prisma = req.app.get('prisma');
  const theme = await renderService.getPublicTheme(prisma, req.params.businessProfileId);
  res.json({ success: true, data: theme });
}));

// GET /api/storefront/:businessProfileId/public-theme — simplified theme for web ordering integration
router.get('/:businessProfileId/public-theme', wrap(async (req, res) => {
  const prisma = req.app.get('prisma');
  const { businessProfileId } = req.params;

  const layout = await prisma.businessStorefrontLayout.findFirst({
    where: { businessProfileId, status: 'PUBLISHED' },
    include: { theme: true },
  });

  if (!layout) {
    const defaultTheme = await prisma.businessStorefrontTheme.findFirst({
      where: { key: 'classic_light', isActive: true },
    });
    return res.json({
      success: true,
      data: {
        accent: defaultTheme?.tokenSet?.accent || '#6C4FD1',
        themeName: defaultTheme?.name || 'Classic',
        hasPublishedLayout: false,
      },
    });
  }

  res.json({
    success: true,
    data: {
      accent: layout.theme?.tokenSet?.accent || '#6C4FD1',
      themeName: layout.theme?.name || 'Classic',
      hasPublishedLayout: true,
      layoutJson: layout.layoutJson,
    },
  });
}));

// ── AUTHENTICATED endpoints ──────────────────────────────────────────────────

// All routes below require auth + active business + settings.manage permission

// GET /api/storefront/me/draft — get or create draft layout for the current business
router.get('/me/draft', protect, protectActive, requirePermission('storefront.manage'), wrap(async (req, res) => {
  const prisma = req.app.get('prisma');
  const businessProfileId = req.businessProfileId || req.user.businessProfileId;
  if (!businessProfileId) return res.status(400).json({ success: false, message: 'No business profile found.' });
  const business = await prisma.businessProfile.findUnique({ where: { id: businessProfileId }, select: { category: true } });
  const draft = await storefrontService.getOrCreateDraft(prisma, businessProfileId, business?.category);
  res.json({ success: true, data: draft });
}));

// GET /api/storefront/me/published — get the published layout
router.get('/me/published', protect, protectActive, requirePermission('storefront.manage'), wrap(async (req, res) => {
  const prisma = req.app.get('prisma');
  const businessProfileId = req.businessProfileId || req.user.businessProfileId;
  if (!businessProfileId) return res.status(400).json({ success: false, message: 'No business profile found.' });
  const published = await storefrontService.getPublishedLayout(prisma, businessProfileId);
  res.json({ success: true, data: published });
}));

// PUT /api/storefront/me/draft — save draft layout
router.put('/me/draft', protect, protectActive, requirePermission('storefront.manage'), wrap(async (req, res) => {
  const prisma = req.app.get('prisma');
  const businessProfileId = req.businessProfileId || req.user.businessProfileId;
  if (!businessProfileId) return res.status(400).json({ success: false, message: 'No business profile found.' });

  const parsed = saveDraftSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: 'Validation failed', errors: parsed.error.flatten() });

  const draft = await storefrontService.saveDraft(prisma, businessProfileId, parsed.data.layoutJson, parsed.data.themeId, parsed.data.expectedUpdatedAt);
  res.json({ success: true, data: draft });
}));

// Mobile and web must compare the same draft snapshot inside the same transaction.
const publishDraft = wrap(async (req, res) => {
  const prisma = req.app.get('prisma');
  const businessProfileId = req.businessProfileId || req.user.businessProfileId;
  if (!businessProfileId) return res.status(400).json({ success: false, message: 'No business profile found.' });

  const expectedUpdatedAt = req.body?.expectedUpdatedAt;
  if (expectedUpdatedAt !== undefined && expectedUpdatedAt !== null && typeof expectedUpdatedAt !== 'string') {
    return res.status(400).json({ success: false, message: 'expectedUpdatedAt must be an ISO timestamp string.' });
  }

  try {
    const published = await storefrontPublishSafeService.publishLayoutSafe(
      prisma,
      businessProfileId,
      req.user.id,
      expectedUpdatedAt || null,
    );
    await renderService.invalidateCache(businessProfileId);
    await prisma.storefrontAnalyticsEvent.create({
      data: {
        businessProfileId,
        eventType: 'layout_published',
        metadata: { themeId: published.themeId, tileCount: published.layoutJson?.tiles?.length || 0, tier: published.tier || 'FREE' },
      },
    }).catch(() => {});

    return res.json({ success: true, data: published, message: 'Storefront published successfully.' });
  } catch (err) {
    if (err.statusCode === 402) {
      return res.status(402).json({
        success: false,
        message: err.message,
        violations: err.violations,
        tier: err.tier,
        stakedBalance: err.stakedBalance,
      });
    }
    if (err.statusCode === 409) {
      return res.status(409).json({ success: false, message: err.message, code: err.code });
    }
    throw err;
  }
});
router.post('/me/publish', protect, protectActive, requirePermission('storefront.manage'), publishDraft);
router.post('/me/publish-safe', protect, protectActive, requirePermission('storefront.manage'), publishDraft);

// GET /api/storefront/me/history — get version history
router.get('/me/history', protect, protectActive, requirePermission('storefront.manage'), wrap(async (req, res) => {
  const prisma = req.app.get('prisma');
  const businessProfileId = req.businessProfileId || req.user.businessProfileId;
  if (!businessProfileId) return res.status(400).json({ success: false, message: 'No business profile found.' });
  const history = await storefrontService.getHistory(prisma, businessProfileId, parseInt(req.query.limit) || 20);
  res.json({ success: true, data: history });
}));

// POST /api/storefront/me/revert — revert to a previous version
router.post('/me/revert', protect, protectActive, requirePermission('storefront.manage'), wrap(async (req, res) => {
  const prisma = req.app.get('prisma');
  const businessProfileId = req.businessProfileId || req.user.businessProfileId;
  if (!businessProfileId) return res.status(400).json({ success: false, message: 'No business profile found.' });

  const parsed = revertSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: 'Validation failed', errors: parsed.error.flatten() });

  const draft = await storefrontService.revertToVersion(prisma, businessProfileId, parsed.data.versionId);
  res.json({ success: true, data: draft, message: 'Reverted to selected version. Review and publish.' });
}));

// POST /api/storefront/me/apply-template — apply a template to the draft
router.post('/me/apply-template', protect, protectActive, requirePermission('storefront.manage'), wrap(async (req, res) => {
  const prisma = req.app.get('prisma');
  const businessProfileId = req.businessProfileId || req.user.businessProfileId;
  if (!businessProfileId) return res.status(400).json({ success: false, message: 'No business profile found.' });

  const parsed = applyTemplateSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: 'Validation failed', errors: parsed.error.flatten() });

  const draft = await storefrontService.applyTemplate(prisma, businessProfileId, parsed.data.templateId);
  res.json({ success: true, data: draft, message: 'Template applied. Review and publish.' });
}));

// GET /api/storefront/me/eligibility — check theme/widget eligibility
router.get('/me/eligibility', protect, protectActive, requirePermission('storefront.manage'), wrap(async (req, res) => {
  const prisma = req.app.get('prisma');
  const businessProfileId = req.businessProfileId || req.user.businessProfileId;
  if (!businessProfileId) return res.status(400).json({ success: false, message: 'No business profile found.' });
  const eligibility = await storefrontService.checkEligibility(prisma, businessProfileId, req.user.id);
  res.json({ success: true, data: eligibility });
}));



// POST /api/storefront/:businessProfileId/events — record a storefront view event (public, optional auth)
router.post('/:businessProfileId/events', wrap(async (req, res) => {
  const prisma = req.app.get('prisma');
  const { businessProfileId } = req.params;
  const { eventType, metadata } = req.body;
  if (!eventType) return res.status(400).json({ success: false, message: 'eventType is required.' });

  // Validate eventType is a storefront event (not arbitrary)
  const allowedEvents = ['storefront_view', 'widget_view', 'cta_click', 'product_tap', 'follow_click', 'review_click', 'message_click', 'share_click'];
  if (!allowedEvents.includes(eventType)) {
    return res.status(400).json({ success: false, message: 'Invalid event type.' });
  }

  // Add viewer info if authenticated (optional)
  const enrichedMetadata = {
    ...metadata,
    viewerId: req.user?.id || null,
    viewerType: req.user ? 'app_user' : 'guest',
  };

  await storefrontService.recordEvent(prisma, businessProfileId, eventType, enrichedMetadata);
  res.json({ success: true });
}));

// GET /api/storefront/me/analytics — get aggregated storefront analytics
router.get('/me/analytics', protect, protectActive, requirePermission('storefront.manage'), wrap(async (req, res) => {
  const prisma = req.app.get('prisma');
  // The business the permission check resolved, as every other /me route
  // reads it. The token never carries businessProfileId, so reading only
  // req.user.businessProfileId answered 400 to everyone.
  const businessProfileId = req.businessProfileId || req.user.businessProfileId;
  if (!businessProfileId) return res.status(400).json({ success: false, message: 'Business profile required.' });

  const days = parseInt(req.query.days, 10) || 30;
  const analytics = await storefrontService.getAnalytics(prisma, businessProfileId, { days });
  res.json({ success: true, data: analytics });
}));

// POST /api/storefront/me/analytics — record an analytics event
router.post('/me/analytics', protect, protectActive, wrap(async (req, res) => {
  const prisma = req.app.get('prisma');
  const businessProfileId = req.businessProfileId || req.user.businessProfileId;
  if (!businessProfileId) return res.status(400).json({ success: false, message: 'No business profile found.' });
  const { eventType, metadata } = req.body;
  if (!eventType) return res.status(400).json({ success: false, message: 'eventType is required.' });
  await storefrontService.recordEvent(prisma, businessProfileId, eventType, metadata || {});
  res.json({ success: true, message: 'Event recorded.' });
}));


// POST /api/storefront/me/media — upload media for a tile (multipart/form-data)
router.post('/me/media', protect, protectActive, requirePermission('storefront.manage'), upload.single('file'), wrap(async (req, res) => {
  const prisma = req.app.get('prisma');
  const businessProfileId = req.businessProfileId || req.user.businessProfileId;
  if (!businessProfileId) return res.status(400).json({ success: false, message: 'No business profile found.' });
  if (!req.file) return res.status(400).json({ success: false, message: 'No file uploaded.' });

  const { uploadToCloudinary } = require('../services/cloudinaryService');
  if (req.body?.purpose === 'studio') {
    if (!/^[a-zA-Z0-9_-]+$/.test(businessProfileId)) return res.status(400).json({ success:false, message:'Invalid business.' });
    const sharp = require('sharp');
    let buffer;
    try {
      const image = sharp(req.file.buffer, { limitInputPixels: 30000000 });
      const {format,pages} = await image.metadata();
      if (!['jpeg','png','webp'].includes(format) || pages > 1) throw new Error('Unsupported image');
      buffer = await image.rotate().resize(2048,2048,{fit:'inside',withoutEnlargement:true}).webp({quality:90}).toBuffer();
    } catch {
      return res.status(400).json({ success:false, message:'Use a still JPEG, PNG or WebP up to 30 megapixels.' });
    }
    if (!require('../services/cloudinaryService').IS_CONFIGURED) {
      return res.status(503).json({success:false,message:'Image storage is unavailable.'});
    }
    const image = await uploadToCloudinary({buffer,originalname:'art.webp',mimetype:'image/webp'},'storefronts',{
      resource_type:'image', folder:'azaman/storefronts/' + businessProfileId,
      public_id:require('node:crypto').randomUUID(), format:'webp', overwrite:false,
    });
    if (!require('../services/storefrontSections').studioImage(image.url)) throw new Error('Unexpected Studio image URL');
    return res.json({success:true,data:{url:image.url}});
  }
  const result = await uploadToCloudinary(req.file, 'storefronts');
  res.json({ success: true, data: { url: result.url, publicId: result.publicId } });
}));

// POST /api/storefront/:businessProfileId/checkout — multi-item cart checkout (Phase C)
// Accepts an array of items [{ productId, quantity, notes, variants }] and
// creates a single BusinessOrder with multiple BusinessOrderItem rows. Each
// line is priced on the server from the product row plus the options picked in
// `variants` (services/storefrontCheckoutLines.js), and tracked stock is held
// in the same transaction (409 INSUFFICIENT_STOCK when there is not enough).
router.post('/:businessProfileId/checkout', protect, protectActive, wrap(async (req, res) => {
  const prisma = req.app.get('prisma');
  const { businessProfileId } = req.params;
  const userId = req.user.id;
  const { items, customerNotes, deliveryNotes, idempotencyKey, paymentMode } = req.body;

  // ── Validation ──────────────────────────────────────────────────────────────
  if (!items || !Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ success: false, message: 'items array is required and must not be empty.' });
  }
  if (items.length > 50) {
    return res.status(400).json({ success: false, message: 'Maximum 50 items per order.' });
  }

  // ── Currency ────────────────────────────────────────────────────────────────
  // currency 'GHS': a cedi cart. Every line is priced from the merchant's own
  // confirmed cedi price (BusinessPrice) plus the picked options' own cedi
  // price changes (priceConfiguredGhsLine); a line with no cedi figure is
  // refused, never converted. The order is kept in cedis (currency 'GHS',
  // amountGhs, the lines' unitPriceGhs / lineTotalGhs) and, under ESCROW, is
  // paid through a cedi escrow funded from the cedi wallet (created by the
  // identity boundary once any promotion has been applied:
  // routes/storefrontCheckoutIntegrityRoutes.js). Omitted or 'USDC': the
  // USDC cart exactly as before.
  const requestedCurrency = req.body.currency == null ? null : String(req.body.currency).trim().toUpperCase();
  if (requestedCurrency && !['GHS', 'USDC'].includes(requestedCurrency)) {
    return res.status(400).json({ success: false, code: 'INVALID_CURRENCY', message: 'currency must be GHS or USDC.' });
  }
  const cedi = requestedCurrency === 'GHS';
  const { cartOfferId } = req.body;
  const privatePrice = cartOfferId != null;
  let agreedPrice = null;
  if (privatePrice) {
    try {
      agreedPrice = basket.agreedTotalOf(req.body.expectedTotalGhs);
    } catch (err) {
      if (!(err instanceof basket.BasketError)) throw err;
    }
    if (!cedi || String(paymentMode ?? 'DIRECT').toUpperCase() !== 'DIRECT' || !idempotencyKey || !agreedPrice?.gt(0) || String(req.body.promotionCode ?? '').trim()) {
      return res.status(400).json({ success: false, code: 'INVALID_CART_OFFER', message: 'Review the store price again before checking out.' });
    }
  }

  // §r42 scoped + fingerprint-aware replay (docs/retail-checkout-integrity.md):
  // the mounted boundary scopes the key upstream; scoped to the authenticated
  // customer + business here, exact fingerprint verified before any replay.
  const checkoutRequestHash = checkoutFingerprint(req.body);
  if (idempotencyKey) {
    const existing = await prisma.businessOrder.findFirst({
      where: { businessProfileId, customerId: userId, idempotencyKey },
      select: { id: true, orderRef: true, status: true, idempotencyRequestHash: true },
    });
    if (existing) {
      return storefrontReplayOrConflict(res, existing, checkoutRequestHash);
    }
  }

  // Verify business exists and is active
  const business = await prisma.businessProfile.findUnique({
    where: { id: businessProfileId },
    select: { id: true, businessName: true, userId: true, isSuspended: true, isPausedByOwner: true, businessMeta: true, category: true },
  });
  if (!business || business.isSuspended) {
    return res.status(404).json({ success: false, message: 'Business not available.' });
  }
  if (business.isPausedByOwner) {
    return res.status(400).json({ success: false, message: 'This business is currently not accepting orders.' });
  }

  // ── Escrow protection enforcement ───────────────────────────────────────────
  // The server is authoritative: never trust the client's paymentMode alone.
  // Omitted paymentMode defaults to DIRECT for backward compatibility.
  const mode = (paymentMode || 'DIRECT').toUpperCase();
  if (mode === 'ESCROW' && business.userId === userId) {
    // The escrow is created here directly (not through createEscrow), so its
    // payer != payee rule is checked here: an owner paying their own store
    // would pay themselves and inflate the store's completed-escrow stats.
    return res.status(409).json({ success: false, code: 'SELF_PAYMENT', message: 'You cannot buy from your own store.' });
  }
  if (mode === 'ESCROW') {
    const { _escrowProtectionAvailable } = require('../services/storefrontRenderService');
    if (!_escrowProtectionAvailable(business)) {
      return res.status(403).json({
        success: false,
        message: 'This store does not offer escrow protection. Choose direct payment instead.',
      });
    }
  }
  if (cedi && mode === 'ESCROW') {
    // Paying from the cedi wallet is behind the admin switch
    // (GlobalSettings.nativeGhsPurchaseEnabled). Checked before anything is
    // written, so a refused cart holds no stock.
    try {
      await require('../services/escrowService').assertNativeGhsPurchaseEnabled(prisma);
    } catch (err) {
      if (err?.code !== 'NATIVE_GHS_PURCHASE_DISABLED') throw err;
      return res.status(503).json({ success: false, code: err.code, message: err.message });
    }
  }

  // Pickup or delivery (services/shopFulfilmentService). Omitted is a
  // pickup; a delivery copies one of the customer's own saved addresses onto
  // the order. Checked before anything is written.
  let fulfilmentFields;
  try {
    fulfilmentFields = await shopFulfilment.fulfilmentForCheckout(prisma, {
      userId, business, fulfilment: req.body.fulfilment, addressId: req.body.addressId, deliveryNotes, items,
    });
  } catch (err) {
    if (!(err instanceof shopFulfilment.ShopFulfilmentError)) throw err;
    return res.status(err.status).json({ success: false, code: err.code, message: err.message });
  }

  // The instant an unpaid order is cancelled automatically (settings:
  // services/orderExpirySettingsService). Null when settings cannot be read;
  // the sweep then falls back to createdAt plus the window.
  const orderExpiresAt = await require('../services/orderExpiryService').deadlineOrNull(prisma, {
    businessProfileId, category: business.category, paymentMode: mode === 'ESCROW' ? 'ESCROW' : 'DIRECT',
  });

  // Fetch all products in one query
  const productIds = items.map(i => i.productId).filter(Boolean);
  if (productIds.length !== items.length) {
    return res.status(400).json({ success: false, message: 'All items must have a productId.' });
  }

  const products = await prisma.businessProduct.findMany({
    where: { id: { in: productIds }, businessProfileId, isActive: true, isAvailable: true },
    select: { id: true, name: true, priceUsdc: true, variants: true, modifierGroups: true, stockQty: true, sizeStock: true, locationId: true },
  });

  const productMap = new Map(products.map(p => [p.id, p]));
  for (const item of items) {
    if (!productMap.has(item.productId)) {
      return res.status(404).json({ success: false, message: `Product ${item.productId} not available.` });
    }
  }
  // Cedi cart: the merchant's confirmed cedi price per product, or a refusal
  // naming every product that has none (no conversion, no 0).
  const ghsPrices = cedi
    ? await priceService.resolveEffectiveGhsPrices(prisma, products.map(p => p.id))
    : null;
  if (cedi) {
    const noGhs = products.filter(p => !ghsPrices.get(p.id));
    if (noGhs.length > 0) {
      return res.status(422).json({
        success: false,
        code: 'GHS_PRICE_UNAVAILABLE',
        message: 'Some items have no confirmed price in cedis yet.',
        productIds: noGhs.map(p => p.id),
      });
    }
  }
  // A product priced only in cedis has no USDC price (priceUsdc NULL). This
  // checkout charges USDC, so it refuses such an item with a typed code
  // rather than charging 0, its options alone, or a converted figure.
  const noUsdc = cedi ? [] : products.filter(p => p.priceUsdc === null || p.priceUsdc === undefined);
  if (noUsdc.length > 0) {
    return res.status(422).json({
      success: false,
      code: 'USDC_PRICE_UNAVAILABLE',
      message: 'Some items are priced in cedis only and cannot be paid in USDC here.',
      productIds: noUsdc.map(p => p.id),
    });
  }

  // Calculate totals and build order items
  // Exact decimals throughout: unit = product price + the picked options'
  // price changes, read from the product row; the client sends no price.
  let totalAmount = new Prisma.Decimal(0);
  const pricedLines = [];
  for (const item of items) {
    const product = productMap.get(item.productId);
    const qty = Number(item.quantity);
    if (!Number.isInteger(qty) || qty < 1 || qty > 1000) {
      return res.status(400).json({ success: false, message: `Invalid quantity for product ${item.productId}.` });
    }
    const line = cedi
      ? priceConfiguredGhsLine(product, item.variants, qty, ghsPrices.get(product.id).amountExact)
      : priceConfiguredLine(product, item.variants, qty);
    if (line.error) {
      const status = line.code === 'INVALID_PRODUCT_OPTIONS' ? 400 : 422;
      return res.status(status).json({ success: false, code: line.code, message: line.error, productId: item.productId });
    }
    totalAmount = totalAmount.plus(cedi ? line.lineTotalGhs : line.lineTotal);
    pricedLines.push({ ...line, productId: item.productId, notes: item.notes ? String(item.notes).slice(0, 500) : null });
  }

  // Tracked stock (stockQty not NULL) must cover every product's total across
  // the cart. The reservation trigger re-checks under a row lock at insert.
  // Units in unpaid orders past their five minutes are there for the taking.
  const needs = itemHold.needsOf(products, pricedLines);
  const takeable = await itemHold.takeableFor(prisma, needs, { buyer: userId });
  const shortfalls = stockShortfalls(productMap, pricedLines, takeable);
  if (shortfalls.length > 0) return insufficientStockResponse(res, shortfalls);

  const orderItemsData = pricedLines.map(line => ({
    productId: line.productId,
    name: line.name,
    unitPrice: line.unitPrice,
    quantity: line.quantity,
    notes: line.notes,
    lineTotal: line.lineTotal,
    ...selectionOf(line),
    ...(cedi ? { unitPriceGhs: line.unitPriceGhs, lineTotalGhs: line.lineTotalGhs } : {}),
  }));
  // Display-only copies (analytics, notification metadata, socket): the order
  // row itself holds the exact Decimal.
  const totalAmountNumber = Number(totalAmount.toFixed(8));

  // Build order title (summary of items)
  const itemSummary = orderItemsData.length === 1
    ? `${orderItemsData[0].name}${orderItemsData[0].quantity > 1 ? ' x' + orderItemsData[0].quantity : ''}`
    : `${orderItemsData.length} items`;
  // Line names carry the chosen options, so keep within the columns' widths.
  const orderTitle = itemSummary.slice(0, 200);

  // Create the order with items in a transaction
  const orderRef = await newBillNumber((ref) => prisma.businessOrder.findUnique({ where: { orderRef: ref } }));

  // Paid outside Azaman: the counted items are this buyer's for a few minutes,
  // and then until somebody else wants them (services/itemHold).
  const heldUntil = cedi && mode !== 'ESCROW' ? await itemHold.holdUntil(prisma, products) : null;
  let locationId;
  try {
    locationId = await branchForOrder(prisma, { businessProfileId, products, locationId: req.body.locationId });
  } catch (err) {
    if (!(err instanceof shopFulfilment.ShopFulfilmentError)) throw err;
    return res.status(err.status).json({ success: false, code: err.code, message: err.message });
  }
  let taken = [];

  const result = await itemHold.withRetry(() => prisma.$transaction(async (tx) => {
    // Before anything is locked for this order.
    taken = await itemHold.takeOver(tx, { businessProfileId, buyer: userId, needs });
    // A dish marked sold out since the checks above is refused here, before
    // the ticket, escrow or order is written.
    const refusal = await findOrderRefusalLocked(tx, { businessProfileId, productIds, lock: 'UPDATE' });
    if (refusal) throw refusal;
    const routing = await shopFulfilment.checkoutRouting(tx, business, fulfilmentFields.fulfilment);

    // For ESCROW mode, create a Ticket (communication channel) + SmartEscrow
    // and link the order to the escrow. This follows the same pattern as
    // bookingEscrowService: Ticket → SmartEscrow → link to parent entity.
    let escrowId = null;
    let ticketId = null;

    // A cedi cart's escrow is a cedi escrow, created after the promotion step
    // (see the Currency note above); only the USDC cart builds one here.
    if (mode === 'ESCROW' && !cedi) {
      const merchantId = business.userId;

      // Fee resolution (same as escrowService / bookingEscrowService)
      const settings = await tx.globalSettings.findUnique({ where: { id: 1 } });
      // Fallback: the schema default (0.5%), the same constant escrowService uses.
      const feePct = settings && settings.smartEscrowFeePct != null
        ? new Prisma.Decimal(String(settings.smartEscrowFeePct))
        : new Prisma.Decimal(String(require('../services/escrowService').SMART_ESCROW_FEE_PCT_DEFAULT));
      const feeUsdc = totalAmount.times(feePct).toDecimalPlaces(6, Prisma.Decimal.ROUND_HALF_UP);

      // Create the ticket (escrow communication channel)
      const ticket = await tx.ticket.create({
        data: {
          creatorId: userId,
          counterpartyId: merchantId,
          name: `Retail Order — ${orderRef}`,
          type: 'ESCROW',
          targetAmount: totalAmount,
          targetCurrency: 'USDC',
          status: 'OPEN',
          businessProfileId,
          lastActivityAt: new Date(),
        },
      });
      ticketId = ticket.id;

      // Create the SmartEscrow in DRAFT status (awaits funding by the customer)
      const escrow = await tx.smartEscrow.create({
        data: {
          ticketId: ticket.id,
          payerId: userId,
          payeeId: merchantId,
          amountUsdc: totalAmount,
          feeUsdc,
          status: 'DRAFT',
          deliveryTerms: `Retail storefront order: ${itemSummary}`,
          expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000), // 24h DRAFT expiry
        },
      });
      escrowId = escrow.id;
    }

    // Reprice after the stock and menu locks. A better automatic deal,
    // a changed option, or even a different unit price with the same
    // subtotal sends the buyer back to review before any order is kept.
    let offerReview;
    if (privatePrice) {
      const scope = { businessProfileId, customerId: userId };
      const current = await basket.priceBasket(tx, { ...scope, items });
      const accepted = await basketWithCartOffer(tx, { ...scope, answer: current, cartOfferId });
      if (!agreedPrice.eq(accepted.totalGhs) || current.lines.length !== pricedLines.length
        || current.lines.some((line, index) => {
          const before = pricedLines[index];
          return line.productId !== before.productId || line.quantity !== before.quantity
            || line.unitGhs !== before.unitPriceGhs.toFixed(2)
            || stableJson(line.variants) !== stableJson(before.selection);
        })) throw changedCartOffer();
      offerReview = {
        ...scope, cartOfferId, lines: current.lines, subtotalGhs: current.subtotalGhs,
        expectedTotalGhs: agreedPrice.toFixed(2),
      };
    }

    const order = await tx.businessOrder.create({
      data: {
        businessProfileId,
        customerId: userId,
        status: 'AWAITING_PAYMENT',
        orderRef,
        title: orderTitle,
        description: `Multi-item storefront order: ${orderItemsData.map(i => i.name + ' x' + i.quantity).join(', ')}`.slice(0, 500),
        ...(cedi
          ? {
              currency: 'GHS', amountGhs: agreedPrice ?? totalAmount, amountUsdc: null,
              ...(privatePrice ? { discountAmount: totalAmount.minus(agreedPrice) } : {}),
            }
          : { amountUsdc: totalAmount }),
        customerNotes: customerNotes ? String(customerNotes).slice(0, 500) : null,
        deliveryNotes: deliveryNotes ? String(deliveryNotes).slice(0, 500) : null,
        fulfilment: fulfilmentFields.fulfilment,
        ...routing,
        ...(fulfilmentFields.deliveryAddress ? { deliveryAddress: fulfilmentFields.deliveryAddress } : {}),
        ...(fulfilmentFields.deliveryNotes !== undefined ? { deliveryNotes: fulfilmentFields.deliveryNotes } : {}),
        // How checkout said it is paid. Staff treat an unpaid order as
        // pay-at-the-store only when this says DIRECT (shopFulfilmentService).
        awaitingShop: cedi && mode !== 'ESCROW' && business.category === 'RETAIL',
        paymentMode: mode === 'ESCROW' ? 'ESCROW' : 'DIRECT',
        ...(locationId ? { locationId } : {}),
        expiresAt: orderExpiresAt,
        ...(heldUntil ? { heldUntil } : {}),
        idempotencyKey: idempotencyKey || null,
        idempotencyRequestHash: idempotencyKey ? checkoutRequestHash : null,
        escrowId,
        ticketId,
        items: {
          create: orderItemsData,
        },
      },
      omit: { shopCourier: true },
      include: { items: true, escrow: true },
    });

    if (offerReview) {
      // Failure rolls back the order, its stock reservations and the
      // quote together. A duplicate key converges on the previous order.
      await cartOffers.redeemCartOffer(tx, { ...offerReview, orderId: order.id });
    }

    // Update product order counts. totalRevenue is the product's USDC
    // revenue (its historical meaning); a cedi line does not add to it. A
    // promotion applied afterwards takes its share back off
    // (services/promotionService.applyPromotionToOrder).
    for (const item of orderItemsData) {
      await tx.businessProduct.update({
        where: { id: item.productId },
        data: {
          totalOrders: { increment: item.quantity },
          ...(cedi ? {} : { totalRevenue: { increment: item.lineTotal } }),
        },
      });
    }

    return order;
  })).catch(async (err) => {
    // The reservation trigger refused a line: someone else took the stock
    // between the pre-check and the insert. Everything rolled back.
    const stockRefusal = insufficientStockFromError(err);
    if (stockRefusal) {
      const product = productMap.get(stockRefusal.productId);
      return {
        insufficientStock: [{
          productId: stockRefusal.productId,
          name: product ? product.name : null,
          requested: pricedLines.filter(l => l.productId === stockRefusal.productId).reduce((n, l) => n + l.quantity, 0),
          available: stockRefusal.available,
        }],
      };
    }
    // r42 convergence: a concurrent request with the SAME durable identity
    // (business + customer + key) won the composite unique race. The whole
    // transaction (ticket, escrow, order, product counters) rolled back —
    // converge on the winner ONLY if it is an exact replay of THIS request;
    // a materially different winner fails closed (409), never a 5xx and
    // never a silent convergence onto the wrong order.
    // The same holds when the menu check refused: the winner may have been
    // written just before the dish sold out, and its retry gets that order.
    const isUniqueViolation = err?.code === 'P2002' || /unique constraint/i.test(err?.message || '');
    const isMenuRefusal = err instanceof OrderAvailabilityError || err instanceof shopFulfilment.ShopFulfilmentError;
    if ((isUniqueViolation || isMenuRefusal || privatePrice) && idempotencyKey) {
      const winner = await prisma.businessOrder.findFirst({
        where: { businessProfileId, customerId: userId, idempotencyKey },
        select: { id: true, orderRef: true, status: true, idempotencyRequestHash: true },
      });
      if (winner) {
        if (isExactReplay(winner, checkoutRequestHash)) {
          return { idempotentWinner: winner };
        }
        return { idempotencyConflict: winner };
      }
    }
    if (isMenuRefusal) return { menuRefusal: err };
    if (privatePrice) {
      if ([400, 403, 404, 409, 422].includes(err.status)) return { offerRefusal: changedCartOffer() };
      logger.error({ err }, '[Cart offer] Checkout failed');
      return { offerRefusal: new basket.BasketError(503, 'CART_OFFER_UNAVAILABLE', 'Unable to confirm this store price. Try again.') };
    }
    throw err;
  });

  if (result.offerRefusal) {
    const { status, code, message } = result.offerRefusal;
    return res.status(status).json({ success: false, code, message });
  }
  if (result.menuRefusal) {
    return sendOrderRefusal(res, result.menuRefusal);
  }

  if (result.insufficientStock) {
    return insufficientStockResponse(res, result.insufficientStock);
  }
  if (result.idempotentWinner) {
    return storefrontReplayOrConflict(res, result.idempotentWinner, checkoutRequestHash);
  }
  if (result.idempotencyConflict) {
    return res.status(409).json({
      success: false,
      message: 'This checkout idempotency key was already used for different cart contents.',
    });
  }
  setImmediate(() => itemHold.tellThoseWhoLost(req.app, taken).catch(() => {}));

  // Track order event
  try {
    await prisma.storefrontAnalyticsEvent.create({
      data: {
        businessProfileId,
        eventType: 'order_placed',
        visitorId: `user_${userId}`,
        metadata: {
          orderId: result.id, orderRef, itemCount: items.length, source: 'cart_checkout',
          ...(cedi ? { currency: 'GHS', amount: (agreedPrice ?? totalAmount).toFixed(2) } : { amount: totalAmountNumber }),
        },
      },
    });
  } catch (_) { /* analytics is best-effort */ }

  // The shop's staff hear of it (the live signal and a notice on their phones)
  // from the checkout boundary (routes/storefrontCheckoutIntegrityRoutes.js)
  // once any promotion has been applied, so the amount is what the customer pays.

  res.status(201).json({ success: true, data: { order: result } });
}));

// POST /api/storefront/:businessProfileId/order — customer places an order from the storefront
// Requires authentication. Creates a BusinessOrder with status AWAITING_PAYMENT
// and one BusinessOrderItem line carrying the chosen options (`variants`, the
// same shape as a cart line) and holding tracked stock, as /checkout does.
router.post('/:businessProfileId/order', protect, protectActive, wrap(async (req, res) => {
  const prisma = req.app.get('prisma');
  const { businessProfileId } = req.params;
  const userId = req.user.id;
  const { productId, quantity = 1, customerNotes, deliveryNotes, idempotencyKey, variants } = req.body;

  if (!productId) return res.status(400).json({ success: false, message: 'productId is required.' });

  const requestHash = orderFingerprint(req.body);
  if (idempotencyKey) {
    const existing = await prisma.businessOrder.findFirst({
      where: { businessProfileId, customerId: userId, idempotencyKey },
      select: { id: true, orderRef: true, status: true, idempotencyRequestHash: true },
    });
    if (existing) {
      return storefrontReplayOrConflict(res, existing, requestHash);
    }
  }

  // Verify business exists and is active
  const business = await prisma.businessProfile.findUnique({
    where: { id: businessProfileId },
    select: { id: true, isSuspended: true, isPausedByOwner: true, businessMeta: true, category: true },
  });
  if (!business || business.isSuspended) {
    return res.status(404).json({ success: false, message: 'Business not available.' });
  }
  if (business.isPausedByOwner) {
    return res.status(400).json({ success: false, message: 'This business is currently not accepting orders.' });
  }

  // Pickup or delivery, as at the cart checkout: omitted is a pickup. This
  // order has no escrow, so it is paid at the store (paymentMode DIRECT).
  let fulfilmentFields;
  try {
    fulfilmentFields = await shopFulfilment.fulfilmentForCheckout(prisma, {
      userId, business, fulfilment: req.body.fulfilment, addressId: req.body.addressId, deliveryNotes,
    });
  } catch (err) {
    if (!(err instanceof shopFulfilment.ShopFulfilmentError)) throw err;
    return res.status(err.status).json({ success: false, code: err.code, message: err.message });
  }

  // The instant an unpaid order is cancelled automatically (settings:
  // services/orderExpirySettingsService). Null when settings cannot be read;
  // the sweep then falls back to createdAt plus the window.
  const orderExpiresAt = await require('../services/orderExpiryService').deadlineOrNull(prisma, {
    businessProfileId, category: business.category, paymentMode: 'DIRECT',
  });

  // Get product and validate
  const product = await prisma.businessProduct.findFirst({
    where: { id: productId, businessProfileId, isActive: true, isAvailable: true },
    select: { id: true, name: true, priceUsdc: true, isActive: true, isAvailable: true, variants: true, modifierGroups: true, stockQty: true, sizeStock: true, locationId: true },
  });
  if (!product) {
    return res.status(404).json({ success: false, message: 'Product not available.' });
  }

  const qty = Math.max(1, parseInt(quantity, 10) || 1);

  // The chosen options must exist on the product; their price changes are
  // read from the product row (services/storefrontCheckoutLines.js).
  const line = priceConfiguredLine(product, variants, qty);
  if (line.error) {
    return res.status(400).json({ success: false, code: line.code, message: line.error });
  }
  const wanted = [{ productId: product.id, quantity: qty, selection: line.selection }];
  const needs = itemHold.needsOf([product], wanted);
  const takeable = await itemHold.takeableFor(prisma, needs, { buyer: userId });
  const shortfalls = stockShortfalls(new Map([[product.id, product]]), wanted, takeable);
  if (shortfalls.length > 0) return insufficientStockResponse(res, shortfalls);

  // ── Currency is explicit, server-priced and durable ───────────────────────
  // The customer never supplies the economic amount; it is always derived here
  // from the merchant's own price row for the requested currency.
  //
  //   currency: 'GHS'  -> the merchant's confirmed BusinessPrice.amountExact,
  //                       exact 2dp x quantity. No confirmed cedi price means a
  //                       refusal, NEVER a silent USDC fallback.
  //   currency: 'USDC' -> product.priceUsdc, exact Decimal x quantity, tagged.
  //   omitted          -> the pre-contract legacy path: USDC from priceUsdc,
  //                       left untagged (currency null) exactly as before, so
  //                       existing clients are unaffected.
  const requestedCurrency = req.body.currency == null ? null : String(req.body.currency).trim().toUpperCase();
  if (requestedCurrency && !['GHS', 'USDC'].includes(requestedCurrency)) {
    return res.status(400).json({ success: false, code: 'INVALID_CURRENCY', message: 'currency must be GHS or USDC.' });
  }

  let moneyFields;
  let lineMoney;
  if (requestedCurrency === 'GHS') {
    // Option price changes are USDC numbers, and no checkout charges a cedi
    // option price (priceDeltaGhs) yet. A selection that changes the price is
    // refused rather than converted or ignored, as on the till and cedi tabs.
    if (selectionChangesPrice(product, line.selection)) {
      return res.status(422).json({
        success: false,
        code: 'GHS_OPTION_PRICE_UNAVAILABLE',
        message: 'These options change the price and are not yet priced in GHS.',
      });
    }
    const ghsPrice = await priceService.resolveEffectiveGhsPrice(prisma, productId);
    if (!ghsPrice) {
      // Fail closed with a typed code: the merchant has not published a
      // confirmed cedi price, so there is no honest cedi amount to charge.
      return res.status(422).json({
        success: false,
        code: 'GHS_PRICE_UNAVAILABLE',
        message: 'This item has no confirmed GHS price yet.',
      });
    }
    moneyFields = {
      currency: 'GHS',
      amountGhs: new Prisma.Decimal(ghsPrice.amountExact).times(qty),
      amountUsdc: null,
    };
    lineMoney = {
      unitPrice: null,
      lineTotal: null,
      unitPriceGhs: new Prisma.Decimal(ghsPrice.amountExact),
      lineTotalGhs: new Prisma.Decimal(ghsPrice.amountExact).times(qty),
    };
  } else {
    // A product priced only in cedis has no USDC price (priceUsdc NULL). This
    // checkout charges USDC, so it refuses such an item with a typed code
    // rather than charging 0, its options alone, or a converted figure.
    if (product.priceUsdc === null || product.priceUsdc === undefined) {
      return res.status(422).json({
        success: false,
        code: 'USDC_PRICE_UNAVAILABLE',
        message: 'This item is priced in cedis only. Pay for it in cedis.',
      });
    }
    moneyFields = {
      currency: requestedCurrency === 'USDC' ? 'USDC' : null,
      amountUsdc: line.lineTotal,
      amountGhs: null,
    };
    lineMoney = { unitPrice: line.unitPrice, lineTotal: line.lineTotal };
  }

  // The total the customer saw, when the app says it (services/basketService).
  let agreedTotal;
  try {
    agreedTotal = basket.agreedTotalOf(req.body.expectedTotalGhs);
  } catch (err) {
    if (!(err instanceof basket.BasketError)) throw err;
    return res.status(err.status).json({ success: false, code: err.code, message: err.message });
  }

  const orderTitle = (qty > 1 ? `${line.name} x${qty}` : line.name).slice(0, 200);

  // Create the order
  const orderRef = await newBillNumber((ref) => prisma.businessOrder.findUnique({ where: { orderRef: ref } }));

  const heldUntil = requestedCurrency === 'GHS' ? await itemHold.holdUntil(prisma, [product]) : null;
  let locationId;
  try {
    locationId = await branchForOrder(prisma, { businessProfileId, products: [product], locationId: req.body.locationId });
  } catch (err) {
    if (!(err instanceof shopFulfilment.ShopFulfilmentError)) throw err;
    return res.status(err.status).json({ success: false, code: err.code, message: err.message });
  }
  let taken = [];

  let order;
  try {
    order = await itemHold.withRetry(() => prisma.$transaction(async (tx) => {
      taken = await itemHold.takeOver(tx, { businessProfileId, buyer: userId, needs });
      // As at the cart checkout: the dish may have sold out since the checks above.
      const refusal = await findOrderRefusalLocked(tx, { businessProfileId, productIds: [productId], lock: 'UPDATE' });
      if (refusal) throw refusal;
      const routing = await shopFulfilment.checkoutRouting(tx, business, fulfilmentFields.fulfilment);
      // The price the product shows: its own offer, if one runs.
      const offered = moneyFields.currency === 'GHS'
        ? await promotions.priceOffersForNewOrder(tx, { businessProfileId, items: [{ productId, unitPrice: lineMoney.unitPriceGhs, quantity: qty }] })
        : null;
      const total = offered ? offered.fields.amountGhs : moneyFields.amountGhs;
      if (agreedTotal && total && !agreedTotal.eq(total)) throw Object.assign(new Error('TOTAL_CHANGED'), { totalNow: total });
      if (offered) await promotions.countUses(tx, offered.chosen);
      const created = await tx.businessOrder.create({
        data: {
          businessProfileId,
          customerId: userId,
          productId,
          status: 'AWAITING_PAYMENT',
          orderRef,
          title: orderTitle,
          description: `Storefront order for ${orderTitle}`.slice(0, 500),
          ...moneyFields,
          ...(offered ? offered.fields : {}),
          customerNotes: customerNotes ? String(customerNotes).slice(0, 500) : null,
          deliveryNotes: deliveryNotes ? String(deliveryNotes).slice(0, 500) : null,
          fulfilment: fulfilmentFields.fulfilment,
          ...routing,
          ...(fulfilmentFields.deliveryAddress ? { deliveryAddress: fulfilmentFields.deliveryAddress } : {}),
          ...(fulfilmentFields.deliveryNotes !== undefined ? { deliveryNotes: fulfilmentFields.deliveryNotes } : {}),
          awaitingShop: requestedCurrency === 'GHS' && business.category === 'RETAIL',
          paymentMode: 'DIRECT',
          ...(locationId ? { locationId } : {}),
          expiresAt: orderExpiresAt,
          ...(heldUntil ? { heldUntil } : {}),
          idempotencyKey: idempotencyKey || null,
          idempotencyRequestHash: idempotencyKey ? requestHash : null,
          // The line: what was bought, with its options, in the order's own
          // currency. Inserting it holds tracked stock (reservation trigger).
          items: {
            create: [{ productId, name: line.name, quantity: qty, ...lineMoney, ...selectionOf(line) }],
          },
        },
        omit: { shopCourier: true },
        include: { items: true },
      });
      return created;
    }));
  } catch (err) {
    if (err.totalNow) return res.status(409).json(basket.totalChanged(err.totalNow));
    // The reservation trigger refused: the last units went to someone else
    // after the pre-check. Nothing was written.
    const stockRefusal = insufficientStockFromError(err);
    if (stockRefusal) {
      return insufficientStockResponse(res, [{
        productId: stockRefusal.productId, name: product.name, requested: qty, available: stockRefusal.available,
      }]);
    }
    // Race convergence: a concurrent request with the SAME durable identity
    // (business + customer + key) committed first — the composite unique
    // refused ours. Converge ONLY if the winner is an exact replay of THIS
    // request (fingerprint match); a materially different winner fails
    // closed with 409, never a silent convergence onto the wrong order.
    // A menu refusal looks for that winner too, as at the cart checkout.
    const isUniqueViolation = err?.code === 'P2002' || /unique constraint/i.test(err?.message || '');
    const isMenuRefusal = err instanceof OrderAvailabilityError || err instanceof shopFulfilment.ShopFulfilmentError;
    if ((isUniqueViolation || isMenuRefusal) && idempotencyKey) {
      const winner = await prisma.businessOrder.findFirst({
        where: { businessProfileId, customerId: userId, idempotencyKey },
        select: { id: true, orderRef: true, status: true, idempotencyRequestHash: true },
      });
      if (winner) {
        return storefrontReplayOrConflict(res, winner, requestHash);
      }
    }
    if (isMenuRefusal) return sendOrderRefusal(res, err);
    throw err;
  }

  setImmediate(() => itemHold.tellThoseWhoLost(req.app, taken).catch(() => {}));

  // Track order event
  try {
    await prisma.storefrontAnalyticsEvent.create({
      data: {
        businessProfileId,
        eventType: 'order_placed',
        visitorId: `user_${userId}`,
        metadata: {
          orderId: order.id,
          productId,
          quantity: qty,
          currency: order.currency || null,
          amount: String(order.currency === 'GHS' ? order.amountGhs : order.amountUsdc),
        },
      },
    });
  } catch (_) { /* analytics is best-effort */ }

  // Its price offer is already in the amount: it is final here.
  shopFulfilment.announceNewOrder(order);
  setImmediate(() => orderNotices.newOrder(req.app, order));

  res.status(201).json({ success: true, data: { order } });
}));

// A buyer can review their purchase without staff-only fulfilment metadata.
const customerHistoryFields = {
  id: true, businessProfileId: true, productId: true, orderRef: true, status: true,
  title: true, description: true, amountGhs: true, amountUsdc: true, currency: true,
  createdAt: true, updatedAt: true, deliveredAt: true, completedAt: true, cancelledAt: true,
  fulfilment: true, shopStage: true, shopStageAt: true, paymentMode: true, escrowId: true,
  customerNotes: true, locationId: true, expiresAt: true,
  escrow: { select: { id: true, status: true, currency: true, amountGhs: true, amountUsdc: true, payerSatisfied: true } },
};

// Keep the earlier wire aliases while reading the current Prisma columns.
const historyRow = row => ({
  ...row,
  businessProfile: { ...row.businessProfile, businessType: row.businessProfile.category,
    ...(Object.hasOwn(row.businessProfile, 'phoneNumber') ? { contactPhone: row.businessProfile.phoneNumber } : {}) },
  product: row.product && { ...row.product, imageUrl: Array.isArray(row.product.imageUrls) ? row.product.imageUrls[0] ?? null : null },
});

// GET /api/storefront/me/orders — customer's storefront order history
router.get('/me/orders', protect, protectActive, wrap(async (req, res) => {
  const prisma = req.app.get('prisma');
  const userId = req.user.id;
  const { status, limit: limitStr, cursor } = req.query;
  const limit = Math.min(parseInt(limitStr, 10) || 20, 50);

  // Never a till sale: old ones carry the cashier's id (src/lib/tillOrder.js).
  const where = { customerId: userId, ...excludingTillOrders() };
  if (status) where.status = String(status).toUpperCase();

  const orders = await prisma.businessOrder.findMany({
    where,
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: limit + 1,
    ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
    select: {
      ...customerHistoryFields,
      businessProfile: {
        select: { id: true, businessName: true, category: true, logoUrl: true },
      },
      product: {
        select: { id: true, name: true, imageUrls: true, priceUsdc: true },
      },
    },
  });

  const hasMore = orders.length > limit;
  const items = hasMore ? orders.slice(0, limit) : orders;

  res.json({
    success: true,
    data: { orders: items.map(historyRow), hasMore, nextCursor: hasMore ? items[items.length - 1].id : null },
  });
}));

// GET /api/storefront/me/orders/:orderId — single order detail for customer
router.get('/me/orders/:orderId', protect, protectActive, wrap(async (req, res) => {
  const prisma = req.app.get('prisma');
  const userId = req.user.id;
  const { orderId } = req.params;

  const order = await prisma.businessOrder.findFirst({
    where: { id: orderId, customerId: userId, ...excludingTillOrders() },
    select: {
      ...customerHistoryFields,
      businessProfile: {
        select: { id: true, businessName: true, category: true, logoUrl: true, phoneNumber: true },
      },
      product: {
        select: { id: true, name: true, imageUrls: true, priceUsdc: true, description: true },
      },
    },
  });

  if (!order) return res.status(404).json({ success: false, message: 'Order not found.' });

  res.json({ success: true, data: { order: historyRow(order) } });
}));

module.exports = router;
