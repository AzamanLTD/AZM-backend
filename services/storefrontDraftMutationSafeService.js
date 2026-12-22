'use strict';

const storefrontService = require('./storefrontService');

function makeError(message, code, statusCode) {
  const error = new Error(message);
  error.code = code;
  error.statusCode = statusCode;
  return error;
}

function parseExpectedUpdatedAt(expectedUpdatedAt) {
  if (expectedUpdatedAt === undefined || expectedUpdatedAt === null || expectedUpdatedAt === '') {
    return null;
  }
  if (typeof expectedUpdatedAt !== 'string') {
    throw makeError(
      'expectedUpdatedAt must be a valid ISO timestamp string.',
      'INVALID_EXPECTED_UPDATED_AT',
      400,
    );
  }
  const expected = new Date(expectedUpdatedAt);
  if (Number.isNaN(expected.getTime())) {
    throw makeError(
      'expectedUpdatedAt must be a valid ISO timestamp string.',
      'INVALID_EXPECTED_UPDATED_AT',
      400,
    );
  }
  return expected;
}

/**
 * Serialize draft mutations per business and, when a client snapshot is
 * supplied, enforce compare-and-swap against the exact observed updatedAt.
 * PostgreSQL advisory locks also cover the no-draft case, where a row lock
 * cannot protect two concurrent create operations.
 */
async function withDraftMutation(prisma, businessProfileId, expectedUpdatedAt, mutate) {
  const expected = parseExpectedUpdatedAt(expectedUpdatedAt);

  return prisma.$transaction(async (tx) => {
    await tx.$queryRawUnsafe(
      'SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtext($1))',
      String(businessProfileId),
    );

    const draft = await tx.businessStorefrontLayout.findUnique({
      where: { businessProfileId_status: { businessProfileId, status: 'DRAFT' } },
      select: { id: true, updatedAt: true },
    });

    if (expected && (!draft || draft.updatedAt.getTime() !== expected.getTime())) {
      throw makeError(
        'Draft was modified by another editor or is no longer available. Refresh before retrying.',
        'STOREFRONT_DRAFT_STALE',
        409,
      );
    }

    return mutate(tx);
  });
}

async function revertToVersionSafe(prisma, businessProfileId, versionId, expectedUpdatedAt) {
  return withDraftMutation(prisma, businessProfileId, expectedUpdatedAt, (tx) =>
    storefrontService.revertToVersion(tx, businessProfileId, versionId),
  );
}

async function applyTemplateSafe(prisma, businessProfileId, templateId, expectedUpdatedAt) {
  return withDraftMutation(prisma, businessProfileId, expectedUpdatedAt, (tx) =>
    storefrontService.applyTemplate(tx, businessProfileId, templateId),
  );
}

async function updateExperienceSafe(prisma, businessProfileId, experience, expectedUpdatedAt) {
  return withDraftMutation(prisma, businessProfileId, expectedUpdatedAt, async (tx) => {
    const draft = await storefrontService.getOrCreateDraft(tx, businessProfileId);
    const draftLayout = draft.layoutJson && typeof draft.layoutJson === 'object' ? draft.layoutJson : {};

    // Older page documents share this field. Normalizing one into a
    // blueprint would irreversibly drop its pages, even on a fresh save.
    if (draftLayout.experience?.schemaVersion === 2) {
      throw makeError(
        'This draft contains an older Studio page. Your settings were not saved. Contact support to preserve the page before changing the layout.',
        'STOREFRONT_LEGACY_PAGE_PRESENT',
        422,
      );
    }
    return tx.businessStorefrontLayout.update({
      where: { id: draft.id },
      data: {
        layoutJson: {
          ...draftLayout,
          experience,
        },
      },
      include: { theme: true },
    });
  });
}

/**
 * The draft with its Experience settings, read under the draft lock so the
 * settings and the updatedAt returned with them are one version. A draft
 * without settings is given `initialExperience` in the same transaction: a
 * separate read and write could put it over settings saved in between.
 */
async function openExperienceSafe(prisma, businessProfileId, category, initialExperience) {
  return withDraftMutation(prisma, businessProfileId, null, async (tx) => {
    const draft = await storefrontService.getOrCreateDraft(tx, businessProfileId, category);
    const draftLayout = draft.layoutJson && typeof draft.layoutJson === 'object' ? draft.layoutJson : {};
    if (draftLayout.experience) return draft;

    return tx.businessStorefrontLayout.update({
      where: { id: draft.id },
      data: { layoutJson: { ...draftLayout, experience: initialExperience } },
      include: { theme: true },
    });
  });
}

module.exports = {
  parseExpectedUpdatedAt,
  withDraftMutation,
  revertToVersionSafe,
  applyTemplateSafe,
  updateExperienceSafe,
  openExperienceSafe,
};
