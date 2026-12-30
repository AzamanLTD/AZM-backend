'use strict';

const express = require('express');
const logger = require('../src/config/logger');
const { protect } = require('../middleware/authMiddleware');
const { protectActive } = require('../middleware/banGuardMiddleware');
const { requirePermission } = require('../middleware/requirePermission');
const experienceBlueprintService = require('../services/experienceBlueprintService');
const storefrontService = require('../services/storefrontService');
const { openExperienceSafe, updateExperienceSafe } = require('../services/storefrontDraftMutationSafeService');
const { renderStorefront, invalidateCache } = require('../services/storefrontRenderService');

const router = express.Router();

function businessProfileIdFromRequest(req) {
  return req.businessProfileId || req.user?.businessProfileId;
}

// The version of the draft the settings belong to. PUT /me/experience takes it
// back as expectedUpdatedAt. The column is timestamp(3) and Prisma writes and
// reads whole milliseconds, so the ISO string names the version exactly.
function draftVersion(draft) {
  return draft.updatedAt.toISOString();
}

router.get('/me/experience', protect, protectActive, requirePermission('storefront.manage'), async (req, res, next) => {
  try {
    const prisma = req.app.get('prisma');
    const businessProfileId = businessProfileIdFromRequest(req);
    if (!businessProfileId) return res.status(400).json({ success: false, message: 'No business profile found.' });

    const business = await prisma.businessProfile.findUnique({
      where: { id: businessProfileId },
      select: { id: true, category: true, businessMeta: true },
    });
    if (!business) return res.status(404).json({ success: false, message: 'Business profile not found.' });

    // Making the first draft fails when no storefront theme is installed: a
    // setup problem, answered 400 with its reason, as GET /me/draft answers
    // it. Any other failure is ours: logged, and a 500 with a generic
    // message. (Every failure here was answered with its own status or 400
    // and its own message, so a database error reached the client as is.)
    let draft;
    try {
      draft = await openExperienceSafe(
        prisma,
        businessProfileId,
        business.category,
        experienceBlueprintService.getExperienceBlueprint(business),
      );
    } catch (err) {
      if (storefrontService.isNoThemesError(err)) {
        return res.status(400).json({ success: false, message: err.message });
      }
      logger.error({ err }, '[storefront.me.experience] the draft could not be made');
      return res.status(500).json({ success: false, message: 'The storefront could not be opened. Try again.' });
    }
    const blueprint = experienceBlueprintService.normalizeExperienceBlueprint(draft.layoutJson.experience, business.category);

    res.json({
      success: true,
      data: {
        category: business.category,
        blueprint,
        draftUpdatedAt: draftVersion(draft),
        defaults: experienceBlueprintService.defaultsForCategory(business.category),
        presets: experienceBlueprintService.PRESETS,
        categoryOptions: experienceBlueprintService.categoryOptions(business.category),
        navigationModes: experienceBlueprintService.NAVIGATION_MODES,
        detailPresentations: experienceBlueprintService.DETAIL_PRESENTATIONS,
        motionTempos: experienceBlueprintService.MOTION_TEMPOS,
        commitStyles: Object.values(experienceBlueprintService.COMMIT_STYLES),
      },
    });
  } catch (err) {
    next(err);
  }
});

router.put('/me/experience', protect, protectActive, requirePermission('storefront.manage'), async (req, res, next) => {
  try {
    const prisma = req.app.get('prisma');
    const businessProfileId = businessProfileIdFromRequest(req);
    if (!businessProfileId) return res.status(400).json({ success: false, message: 'No business profile found.' });

    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
      return res.status(400).json({ success: false, message: 'Invalid experience blueprint.' });
    }

    const business = await prisma.businessProfile.findUnique({
      where: { id: businessProfileId },
      select: { id: true, category: true },
    });
    if (!business) return res.status(404).json({ success: false, message: 'Business profile not found.' });

    const { expectedUpdatedAt, ...blueprintInput } = req.body;
    // A save that does not name the version it was made from would replace
    // another editor's settings unseen.
    if (!expectedUpdatedAt) {
      return res.status(428).json({
        success: false,
        code: 'EXPECTED_UPDATED_AT_REQUIRED',
        message: 'Name the draft version these settings were made from (expectedUpdatedAt). Load the experience settings again.',
      });
    }
    // The stored settings are needed for what this client left out. Reading
    // them before the draft lock is safe: if the draft changes in between, its
    // version is no longer expectedUpdatedAt and the save below is a 409.
    const current = await prisma.businessStorefrontLayout.findUnique({
      where: { businessProfileId_status: { businessProfileId, status: 'DRAFT' } },
      select: { layoutJson: true },
    });
    const blueprint = experienceBlueprintService.blueprintForSave(
      blueprintInput,
      current?.layoutJson?.experience,
      business.category,
    );

    if (!require('../services/storefrontSections').ownsArt(blueprint.sections, businessProfileId)) {
      return res.status(400).json({ success:false, code:'INVALID_SECTIONS', message:'Choose images uploaded for this business.' });
    }
    const draft = await updateExperienceSafe(prisma, businessProfileId, blueprint, expectedUpdatedAt);
    await invalidateCache(businessProfileId);

    res.json({
      success: true,
      data: blueprint,
      draftUpdatedAt: draftVersion(draft),
      message: 'Experience settings saved to the storefront draft. Publish the storefront to make them live.',
    });
  } catch (err) {
    if (err.statusCode === 409 || err.code === 'INVALID_EXPECTED_UPDATED_AT' || err.code === 'INVALID_PRESENTATION' || err.code === 'INVALID_STYLING' || err.code === 'INVALID_COMPONENTS' || err.code === 'INVALID_SECTIONS' || err.code === 'INVALID_WELCOME' || err.code === 'STOREFRONT_LEGACY_PAGE_PRESENT') {
      return res.status(err.statusCode || 400).json({
        success: false,
        message: err.message,
        code: err.code,
      });
    }
    next(err);
  }
});

router.get('/:businessProfileId/experience', async (req, res, next) => {
  try {
    const prisma = req.app.get('prisma');
    const rendered = await renderStorefront(prisma, req.params.businessProfileId);
    if (!rendered) {
      return res.status(404).json({ success: false, message: 'Experience not available.' });
    }

    res.json({ success: true, data: rendered.experience });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
