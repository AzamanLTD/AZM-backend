'use strict';

// =============================================================================
// AZAMAN — EXPERIENCE BLUEPRINT
//
// Describes how a marketplace journey should behave without becoming an
// arbitrary page or animation builder. Domain data remains authoritative in
// the existing catalog, hotel and transit models.
// =============================================================================

const EXPERIENCE_BLUEPRINT_VERSION = 1;

const PRESETS = Object.freeze({
  DINING_JOURNEY: 'DINING_JOURNEY',
  SHOP_FLOOR: 'SHOP_FLOOR',
  BUILDING_WALK: 'BUILDING_WALK',
  TRAVEL_JOURNEY: 'TRAVEL_JOURNEY',
  SERVICE_JOURNEY: 'SERVICE_JOURNEY',
});

const NAVIGATION_MODES = Object.freeze([
  'CONTEXTUAL',
  'FLOOR_TRAVERSE',
  'AISLE_TRAVERSE',
  'JOURNEY_TIMELINE',
]);

const DETAIL_PRESENTATIONS = Object.freeze([
  'MORPH',
  'DISH_DOSSIER',
  'PRODUCT_DOSSIER',
  'ROOM_DOSSIER',
  'SEAT_DOSSIER',
  'SERVICE_DOSSIER',
]);

const MOTION_TEMPOS = Object.freeze(['RELAXED', 'BALANCED', 'QUICK']);
const COMMIT_STYLES = Object.freeze({
  MATERIAL: 'MATERIAL',
  PAPER_RIP: 'PAPER_RIP',
  LIFT_INTO_TRAY: 'LIFT_INTO_TRAY',
});

const CATEGORY_OPTIONS = Object.freeze({
  FOOD_BEVERAGE: Object.freeze({
    navigationModes: Object.freeze(['CONTEXTUAL']),
    detailPresentations: Object.freeze(['MORPH', 'DISH_DOSSIER']),
    commitStyles: Object.freeze([COMMIT_STYLES.MATERIAL, COMMIT_STYLES.PAPER_RIP]),
    customerContext: Object.freeze({ tableNumber: true, serviceMode: true, passenger: false }),
    persistentTray: true,
  }),
  RETAIL: Object.freeze({
    navigationModes: Object.freeze(['CONTEXTUAL', 'AISLE_TRAVERSE']),
    detailPresentations: Object.freeze(['MORPH', 'PRODUCT_DOSSIER']),
    commitStyles: Object.freeze([COMMIT_STYLES.MATERIAL, COMMIT_STYLES.LIFT_INTO_TRAY]),
    customerContext: Object.freeze({ tableNumber: false, serviceMode: false, passenger: false }),
    persistentTray: true,
  }),
  HOSPITALITY: Object.freeze({
    navigationModes: Object.freeze(['CONTEXTUAL', 'FLOOR_TRAVERSE']),
    detailPresentations: Object.freeze(['MORPH', 'ROOM_DOSSIER']),
    commitStyles: Object.freeze([COMMIT_STYLES.MATERIAL]),
    customerContext: Object.freeze({ tableNumber: false, serviceMode: false, passenger: false }),
    persistentTray: false,
  }),
  LOGISTICS: Object.freeze({
    navigationModes: Object.freeze(['CONTEXTUAL', 'JOURNEY_TIMELINE']),
    detailPresentations: Object.freeze(['MORPH', 'SEAT_DOSSIER']),
    commitStyles: Object.freeze([COMMIT_STYLES.MATERIAL]),
    customerContext: Object.freeze({ tableNumber: false, serviceMode: false, passenger: true }),
    persistentTray: false,
  }),
  DEFAULT: Object.freeze({
    navigationModes: Object.freeze(['CONTEXTUAL']),
    detailPresentations: Object.freeze(['MORPH', 'SERVICE_DOSSIER']),
    commitStyles: Object.freeze([COMMIT_STYLES.MATERIAL]),
    customerContext: Object.freeze({ tableNumber: false, serviceMode: false, passenger: false }),
    persistentTray: false,
  }),
});

// The storefront look a business chose: one of our own templates for its
// vertical and a few closed settings. Optional: a store that never chose one
// has no `presentation` key at all, and keeps the look it has today.
const PRESENTATION_VERSION = 1;
const PRESENTATION_TEMPLATES = Object.freeze({
  RETAIL: Object.freeze(['lookbook', 'drop', 'aisles', 'catalogue', 'spotlight', 'boutique']),
  FOOD_BEVERAGE: Object.freeze(['dishbook', 'counter', 'tasting', 'combos', 'cafe', 'market']),
  HOSPITALITY: Object.freeze(['tower', 'villas', 'retreat']),
  LOGISTICS: Object.freeze(['departures', 'route', 'fleet']),
  FUEL: Object.freeze(['station', 'services', 'finder']),
});
const PRESENTATION_PALETTES = Object.freeze(['brand', 'ink', 'clay', 'forest', 'plum', 'ocean']);
const PRESENTATION_MEDIA = Object.freeze(['square', 'portrait', 'landscape']);
const PRESENTATION_DENSITIES = Object.freeze(['airy', 'compact']);
const PRESENTATION_HEADING_MAX = 60;
const PRESENTATION_SELECTION_MAX = 12;
const PRESENTATION_FIELDS = Object.freeze([
  'version', 'template', 'palette', 'heading', 'selection', 'media', 'density', 'showDescription',
]);
const PRODUCT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
// Control characters, line and paragraph separators, text-direction overrides,
// and half surrogate pairs (which a jsonb column refuses).
const UNSAFE_HEADING = /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}\u202A-\u202E\u2066-\u2069]/u;

function categoryKey(category) {
  return String(category || '').trim().toUpperCase();
}

function categoryOptions(category) {
  return CATEGORY_OPTIONS[categoryKey(category)] || CATEGORY_OPTIONS.DEFAULT;
}

function presetForCategory(category) {
  switch (categoryKey(category)) {
    case 'FOOD_BEVERAGE': return PRESETS.DINING_JOURNEY;
    case 'RETAIL': return PRESETS.SHOP_FLOOR;
    case 'HOSPITALITY': return PRESETS.BUILDING_WALK;
    case 'LOGISTICS': return PRESETS.TRAVEL_JOURNEY;
    default: return PRESETS.SERVICE_JOURNEY;
  }
}

function defaultsForCategory(category) {
  const key = categoryKey(category);
  const options = categoryOptions(key);
  const base = {
    schemaVersion: EXPERIENCE_BLUEPRINT_VERSION,
    preset: presetForCategory(key),
    navigation: {
      mode: options.navigationModes[0],
      showProgress: true,
      allowDirectJump: false,
    },
    detail: {
      presentation: options.detailPresentations[options.detailPresentations.length - 1],
      showGallery: true,
      showSpecifications: true,
      showOptions: true,
      showQuantity: true,
    },
    customerContext: {
      enabled: true,
      tableNumber: options.customerContext.tableNumber,
      serviceMode: options.customerContext.serviceMode,
      passenger: options.customerContext.passenger,
    },
    commit: {
      style: options.commitStyles[0],
      persistentTray: options.persistentTray,
    },
    motion: { tempo: 'BALANCED', reducedMotionSafe: true },
  };

  if (key === 'FOOD_BEVERAGE') {
    base.detail.presentation = 'DISH_DOSSIER';
    base.commit.style = COMMIT_STYLES.PAPER_RIP;
  } else if (key === 'HOSPITALITY') {
    base.navigation.mode = 'FLOOR_TRAVERSE';
    base.detail.presentation = 'ROOM_DOSSIER';
  } else if (key === 'RETAIL') {
    base.navigation.mode = 'AISLE_TRAVERSE';
    base.detail.presentation = 'PRODUCT_DOSSIER';
    base.commit.style = COMMIT_STYLES.LIFT_INTO_TRAY;
  } else if (key === 'LOGISTICS') {
    base.navigation.mode = 'JOURNEY_TIMELINE';
    base.detail.presentation = 'SEAT_DOSSIER';
  }

  return base;
}

function asPlainObject(value) {
  if (!value) return {};
  if (typeof value === 'string') {
    try { return JSON.parse(value); } catch (_) { return {}; }
  }
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function bool(value, fallback) {
  return typeof value === 'boolean' ? value : fallback;
}

function enumValue(value, allowed, fallback) {
  return allowed.includes(value) ? value : fallback;
}

/** Why `value` is not a presentation this category can use, or null when it is one. */
function presentationProblem(value, category) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return 'presentation must be an object, or null to clear it.';
  const unknown = Object.keys(value).find((field) => !PRESENTATION_FIELDS.includes(field));
  if (unknown !== undefined) return 'presentation has a field that is not supported.';
  const missing = PRESENTATION_FIELDS.find((field) => !Object.prototype.hasOwnProperty.call(value, field));
  if (missing) return `presentation.${missing} is required.`;

  if (value.version !== PRESENTATION_VERSION) return `presentation.version must be ${PRESENTATION_VERSION}.`;
  const templates = PRESENTATION_TEMPLATES[categoryKey(category)];
  if (!templates) return 'Storefront templates are not available for this business category.';
  if (!templates.includes(value.template)) return `presentation.template must be one of: ${templates.join(', ')}.`;
  if (!PRESENTATION_PALETTES.includes(value.palette)) return `presentation.palette must be one of: ${PRESENTATION_PALETTES.join(', ')}.`;
  if (typeof value.heading !== 'string' || value.heading.length > PRESENTATION_HEADING_MAX || UNSAFE_HEADING.test(value.heading)) {
    return `presentation.heading must be one line of plain text, up to ${PRESENTATION_HEADING_MAX} characters.`;
  }
  if (
    !Array.isArray(value.selection)
    || value.selection.length > PRESENTATION_SELECTION_MAX
    || !value.selection.every((id) => typeof id === 'string' && PRODUCT_ID.test(id))
    || new Set(value.selection).size !== value.selection.length
  ) {
    return `presentation.selection must be up to ${PRESENTATION_SELECTION_MAX} different product IDs.`;
  }
  if (!PRESENTATION_MEDIA.includes(value.media)) return `presentation.media must be one of: ${PRESENTATION_MEDIA.join(', ')}.`;
  if (!PRESENTATION_DENSITIES.includes(value.density)) return `presentation.density must be one of: ${PRESENTATION_DENSITIES.join(', ')}.`;
  if (typeof value.showDescription !== 'boolean') return 'presentation.showDescription must be true or false.';
  return null;
}

/** Reading: the stored presentation, or null when there is none this category can use. */
function readPresentation(value, category) {
  if (presentationProblem(value, category)) return null;
  return {
    version: value.version,
    template: value.template,
    palette: value.palette,
    heading: value.heading,
    selection: [...value.selection],
    media: value.media,
    density: value.density,
    showDescription: value.showDescription,
  };
}

/**
 * Saving: the normalized blueprint to store in place of `stored`.
 * `presentation` left out keeps the stored one, because clients made before it
 * do not send it; null clears it; anything else must be valid or the save is
 * refused whole (400 INVALID_PRESENTATION).
 */
function blueprintForSave(input, stored, category) {
  const raw = asPlainObject(input);
  let { presentation } = raw;
  if (presentation === undefined) {
    presentation = asPlainObject(stored).presentation;
  } else if (presentation !== null) {
    const problem = presentationProblem(presentation, category);
    if (problem) {
      const error = new Error(problem);
      error.code = 'INVALID_PRESENTATION';
      error.statusCode = 400;
      throw error;
    }
  }
  return normalizeExperienceBlueprint({ ...raw, presentation }, category);
}

function normalizeExperienceBlueprint(input, category) {
  const key = categoryKey(category);
  const defaults = defaultsForCategory(key);
  const options = categoryOptions(key);
  const raw = asPlainObject(input);
  const preset = enumValue(raw.preset, [defaults.preset], defaults.preset);
  const presentation = readPresentation(raw.presentation, key);

  return {
    schemaVersion: EXPERIENCE_BLUEPRINT_VERSION,
    preset,
    navigation: {
      mode: enumValue(raw.navigation?.mode, options.navigationModes, defaults.navigation.mode),
      showProgress: bool(raw.navigation?.showProgress, defaults.navigation.showProgress),
      allowDirectJump: false,
    },
    detail: {
      presentation: enumValue(raw.detail?.presentation, options.detailPresentations, defaults.detail.presentation),
      showGallery: bool(raw.detail?.showGallery, defaults.detail.showGallery),
      showSpecifications: bool(raw.detail?.showSpecifications, defaults.detail.showSpecifications),
      showOptions: bool(raw.detail?.showOptions, defaults.detail.showOptions),
      showQuantity: bool(raw.detail?.showQuantity, defaults.detail.showQuantity),
    },
    customerContext: {
      enabled: bool(raw.customerContext?.enabled, defaults.customerContext.enabled),
      tableNumber: options.customerContext.tableNumber
        ? bool(raw.customerContext?.tableNumber, defaults.customerContext.tableNumber)
        : false,
      serviceMode: options.customerContext.serviceMode
        ? bool(raw.customerContext?.serviceMode, defaults.customerContext.serviceMode)
        : false,
      passenger: options.customerContext.passenger
        ? bool(raw.customerContext?.passenger, defaults.customerContext.passenger)
        : false,
    },
    commit: {
      style: enumValue(raw.commit?.style, options.commitStyles, defaults.commit.style),
      persistentTray: options.persistentTray
        ? bool(raw.commit?.persistentTray, defaults.commit.persistentTray)
        : false,
    },
    motion: {
      tempo: enumValue(raw.motion?.tempo, MOTION_TEMPOS, defaults.motion.tempo),
      reducedMotionSafe: true,
    },
    ...(presentation ? { presentation } : {}),
  };
}

function getStoredBlueprint(businessMeta) {
  return asPlainObject(businessMeta).experienceBlueprint || null;
}

function getExperienceBlueprint(business) {
  const defaults = defaultsForCategory(business?.category);
  const stored = getStoredBlueprint(business?.businessMeta);
  return stored ? normalizeExperienceBlueprint(stored, business?.category) : defaults;
}

async function saveExperienceBlueprint(prisma, businessProfileId, blueprint) {
  // Read, change and write with the row locked, so another writer of
  // businessMeta (the portal look, permission templates) at the same moment
  // is neither lost nor loses this.
  const updated = await prisma.$transaction(async (tx) => {
    const locked = await tx.$queryRaw`SELECT "category", "businessMeta" FROM "BusinessProfile" WHERE "id" = ${businessProfileId} FOR UPDATE`;
    const business = locked[0];
    if (!business) {
      const error = new Error('Business profile not found.');
      error.statusCode = 404;
      throw error;
    }
    const meta = asPlainObject(business.businessMeta);
    const normalized = blueprintForSave(blueprint, meta.experienceBlueprint, business.category);
    return tx.businessProfile.update({
      where: { id: businessProfileId },
      data: { businessMeta: { ...meta, experienceBlueprint: normalized } },
      select: { id: true, category: true, businessMeta: true },
    });
  });

  return getExperienceBlueprint(updated);
}

module.exports = {
  EXPERIENCE_BLUEPRINT_VERSION,
  PRESETS,
  NAVIGATION_MODES,
  DETAIL_PRESENTATIONS,
  MOTION_TEMPOS,
  COMMIT_STYLES,
  CATEGORY_OPTIONS,
  PRESENTATION_TEMPLATES,
  categoryOptions,
  presetForCategory,
  defaultsForCategory,
  normalizeExperienceBlueprint,
  blueprintForSave,
  getExperienceBlueprint,
  saveExperienceBlueprint,
};