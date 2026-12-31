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
  // The station owns the grade and amount review. A layout cannot turn a
  // request into a basket, a payment or permission to operate a pump.
  FUEL: Object.freeze({
    navigationModes: Object.freeze(['CONTEXTUAL']),
    detailPresentations: Object.freeze(['MORPH', 'SERVICE_DOSSIER']),
    commitStyles: Object.freeze([COMMIT_STYLES.MATERIAL]),
    customerContext: Object.freeze({ tableNumber: false, serviceMode: false, passenger: false }),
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
  FUEL: Object.freeze(['station', 'services', 'finder', 'pump_board', 'pump_ticket']),
});
const PRESENTATION_PALETTES = Object.freeze(['brand', 'ink', 'clay', 'forest', 'plum', 'ocean']);
const PRESENTATION_MEDIA = Object.freeze(['square', 'portrait', 'landscape']);
const PRESENTATION_DENSITIES = Object.freeze(['airy', 'compact']);
const PRESENTATION_HEADING_MAX = 60;
const PRESENTATION_SELECTION_MAX = 12;
const PRESENTATION_FIELDS = Object.freeze([
  'version', 'template', 'palette', 'heading', 'selection', 'media', 'density', 'showDescription',
]);
// The welcome is independent of the page template. Artwork and brand colours
// still come from the store's existing identity, never from this setting.
const DEFAULT_WELCOME = Object.freeze({ version: 1, template: 'signature', palette: 'brand', motion: 'settle' });
const WELCOME_OPTIONS = Object.freeze({
  version: Object.freeze([1]),
  template: Object.freeze(['signature', 'curtain']),
  palette: Object.freeze(['brand', 'logo']),
  motion: Object.freeze(['settle', 'reveal']),
});
// Older clients require exactly four fields in welcome. A sibling keeps that
// contract intact. With no saved placement the header uses the centre.
const WELCOME_PLACEMENTS = Object.freeze(['center', 'left']);
// How the chosen template is drawn: `styling`, stored beside `presentation` and
// never inside it, because clients made before it refuse an unknown field
// there. Optional, and meaningless without a presentation.
const STYLING_VERSION = 1;
const STYLING_OPTIONS = Object.freeze({
  price: Object.freeze(['aligned', 'below', 'tag', 'overlay']),
  heading: Object.freeze(['editorial', 'clean', 'bold']),
  label: Object.freeze(['plain', 'category', 'numbered']),
  photo: Object.freeze(['original', 'soft', 'whole', 'hidden']),
});
const STYLING_FIELDS = Object.freeze(['version', ...Object.keys(STYLING_OPTIONS)]);
// A tag or an overlay is drawn on the photo, so it needs a template that draws
// one large enough, and a photo that is shown.
const PRICES_ON_PHOTO = Object.freeze(['tag', 'overlay']);
const TEMPLATES_WITH_PRICE_ON_PHOTO = Object.freeze(['lookbook', 'drop', 'spotlight', 'boutique', 'dishbook', 'cafe']);
// These list in words and have no photo to soften or hide.
const TEMPLATES_WITHOUT_PHOTOS = Object.freeze(['tasting', 'departures', 'route', 'station', 'services', 'finder', 'pump_board', 'pump_ticket']);
// The parts a storefront is built from: `components`, stored beside `styling`
// for the same reason. Optional, needs a presentation, and only for the
// verticals listed here. Every choice works with every template.
const { validSections } = require('./storefrontSections');
const COMPONENTS_VERSION = 1;
const COMPONENTS_CATEGORIES = Object.freeze(['RETAIL', 'FOOD_BEVERAGE']);
const COMPONENTS_OPTIONS = Object.freeze({
  header: Object.freeze(['compact', 'centered', 'split']),
  banner: Object.freeze(['none', 'panorama', 'poster', 'collage']),
  edge: Object.freeze(['straight', 'round', 'wave']),
  body: Object.freeze(['paper', 'cream', 'midnight']),
  type: Object.freeze(['modern', 'editorial', 'bold']),
  categories: Object.freeze(['chips', 'photos', 'tiles']),
  icons: Object.freeze(['outline', 'solid', 'colour']),
  cards: Object.freeze(['rows', 'grid', 'shelf']),
  action: Object.freeze(['circle', 'pill', 'bar']),
});
const COMPONENTS_FIELDS = Object.freeze(['version', ...Object.keys(COMPONENTS_OPTIONS)]);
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
    // Both Studio and Flutter understand this v1 preset for stations.
    case 'FUEL': return PRESETS.SERVICE_JOURNEY;
    default: return PRESETS.SERVICE_JOURNEY;
  }
}

function defaultWelcome(category) {
  return Object.hasOwn(PRESENTATION_TEMPLATES, categoryKey(category)) ? { ...DEFAULT_WELCOME } : undefined;
}

function defaultsForCategory(category) {
  const key = categoryKey(category);
  const options = categoryOptions(key);
  const welcome = defaultWelcome(key);
  const base = {
    schemaVersion: EXPERIENCE_BLUEPRINT_VERSION,
    preset: presetForCategory(key),
    ...(welcome ? { welcome } : {}),
    navigation: {
      mode: options.navigationModes[0],
      showProgress: true,
      allowDirectJump: false,
    },
    detail: {
      presentation: options.detailPresentations[options.detailPresentations.length - 1],
      showGallery: true,
      showSpecifications: true,
      showOptions: key !== 'FUEL',
      showQuantity: key !== 'FUEL',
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
 * Why `value` is not a styling `template` can use, or null when it is one.
 * Without a template only the rules that need none are checked.
 */
function stylingProblem(value, template) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return 'styling must be an object, or null to clear it.';
  if (Object.keys(value).some((field) => !STYLING_FIELDS.includes(field))) return 'styling has a field that is not supported.';
  const missing = STYLING_FIELDS.find((field) => !Object.prototype.hasOwnProperty.call(value, field));
  if (missing) return `styling.${missing} is required.`;

  if (value.version !== STYLING_VERSION) return `styling.version must be ${STYLING_VERSION}.`;
  for (const [field, allowed] of Object.entries(STYLING_OPTIONS)) {
    if (!allowed.includes(value[field])) return `styling.${field} must be one of: ${allowed.join(', ')}.`;
  }
  const priceOnPhoto = PRICES_ON_PHOTO.includes(value.price);
  if (value.photo === 'whole' && (priceOnPhoto || (template && !PRESENTATION_TEMPLATES.RETAIL.includes(template)))) return 'Whole photos require a Shop layout with the price outside the image.';
  if (priceOnPhoto && value.photo === 'hidden') return `styling.price "${value.price}" needs a photo that is shown.`;
  if (!template) return null;
  if (priceOnPhoto && !TEMPLATES_WITH_PRICE_ON_PHOTO.includes(template)) {
    return `styling.price "${value.price}" is not available for the ${template} template.`;
  }
  if (value.photo !== 'original' && TEMPLATES_WITHOUT_PHOTOS.includes(template)) {
    return `styling.photo must be original for the ${template} template.`;
  }
  return null;
}

/** Reading: the stored styling, or null when there is none this presentation can use. */
function readStyling(value, presentation) {
  if (!presentation || stylingProblem(value, presentation.template)) return null;
  return {
    version: value.version,
    price: value.price,
    heading: value.heading,
    label: value.label,
    photo: value.photo,
  };
}

/** Why `value` is not a set of components this category can use, or null when it is one. */
function componentsProblem(value, category) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return 'components must be an object, or null to clear it.';
  if (Object.keys(value).some((field) => !COMPONENTS_FIELDS.includes(field))) return 'components has a field that is not supported.';
  const missing = COMPONENTS_FIELDS.find((field) => !Object.prototype.hasOwnProperty.call(value, field));
  if (missing) return `components.${missing} is required.`;

  if (value.version !== COMPONENTS_VERSION) return `components.version must be ${COMPONENTS_VERSION}.`;
  if (!COMPONENTS_CATEGORIES.includes(categoryKey(category))) return 'Storefront components are not available for this business category.';
  for (const [field, allowed] of Object.entries(COMPONENTS_OPTIONS)) {
    if (!allowed.includes(value[field])) return `components.${field} must be one of: ${allowed.join(', ')}.`;
  }
  return null;
}

/** Reading: the stored components, or null when there are none this store can use. */
function readComponents(value, presentation, category) {
  if (!presentation || componentsProblem(value, category)) return null;
  return Object.fromEntries(COMPONENTS_FIELDS.map((field) => [field, value[field]]));
}

function welcomeProblem(value, category, schemaVersion = EXPERIENCE_BLUEPRINT_VERSION) {
  if (schemaVersion !== EXPERIENCE_BLUEPRINT_VERSION) return 'Welcome requires a supported experience blueprint version.';
  if (!Object.hasOwn(PRESENTATION_TEMPLATES, categoryKey(category))) return 'Welcome is not available for this business category.';
  if (!value || typeof value !== 'object' || Array.isArray(value)) return 'welcome must be a style object, or null to restore the default style.';
  if (Object.keys(value).some((field) => !Object.hasOwn(WELCOME_OPTIONS, field))) return 'welcome has a field that is not supported.';
  for (const [field, allowed] of Object.entries(WELCOME_OPTIONS)) {
    if (!Object.hasOwn(value, field)) return `welcome.${field} is required.`;
    if (!allowed.includes(value[field])) return `welcome.${field} must be one of: ${allowed.join(', ')}.`;
  }
  return null;
}

function readWelcome(blueprint, category) {
  if (!Object.hasOwn(blueprint, 'welcome') || welcomeProblem(blueprint.welcome, category, blueprint.schemaVersion)) return null;
  const { version, template, palette, motion } = blueprint.welcome;
  return { version, template, palette, motion };
}

function invalidSave(message, code) {
  const error = new Error(message);
  error.code = code;
  error.statusCode = 400;
  return error;
}

/**
 * Saving: the normalized blueprint to store in place of `stored`.
 * `presentation` left out keeps the stored one, because clients made before it
 * do not send it; null clears it; anything else must be valid or the save is
 * refused whole (400 INVALID_PRESENTATION).
 *
 * `styling` follows the same rules (400 INVALID_STYLING), checked against the
 * presentation this save ends with. A stored styling that a newly chosen
 * template cannot use is dropped, and no presentation means no styling.
 *
 * `components` follows the same rules (400 INVALID_COMPONENTS), checked against
 * the business category: no presentation means no components either.
 *
 * Every launch storefront has a welcome, independent of its presentation.
 * Legacy editors can reset it to the default style and centered logo with
 * null. Omitting it keeps the existing style and placement.
 */
function blueprintForSave(input, stored, category) {
  const raw = asPlainObject(input);
  const before = asPlainObject(stored);
  let { presentation, styling, components } = raw;
  if (presentation === undefined) {
    presentation = before.presentation;
  } else if (presentation !== null) {
    const problem = presentationProblem(presentation, category);
    if (problem) throw invalidSave(problem, 'INVALID_PRESENTATION');
  }
  if (styling === undefined) {
    styling = before.styling;
  } else if (styling !== null) {
    const problem = stylingProblem(styling, readPresentation(presentation, category)?.template);
    if (problem) throw invalidSave(problem, 'INVALID_STYLING');
  }
  if (components === undefined) {
    components = before.components;
  } else if (components !== null) {
    const problem = componentsProblem(components, category);
    if (problem) throw invalidSave(problem, 'INVALID_COMPONENTS');
  }
  const sections = raw.sections === undefined ? before.sections : raw.sections;
  if (raw.sections != null && (!validSections(sections) || !readComponents(components, readPresentation(presentation, category), category))) {
    throw invalidSave('Sections require a valid component page and supported settings.', 'INVALID_SECTIONS');
  }
  const suppliedWelcome = Object.hasOwn(raw, 'welcome') && raw.welcome !== undefined;
  const previousWelcome = readWelcome(before, category);
  const welcome = suppliedWelcome ? raw.welcome : (previousWelcome ?? defaultWelcome(category));
  if (suppliedWelcome && welcome !== null) {
    const problem = welcomeProblem(welcome, category, raw.schemaVersion);
    if (problem) throw invalidSave(problem, 'INVALID_WELCOME');
  }
  if (raw.welcomePlacement != null && !WELCOME_PLACEMENTS.includes(raw.welcomePlacement)) {
    throw invalidSave('welcomePlacement must be center or left.', 'INVALID_WELCOME');
  }
  const welcomePlacement = raw.welcomePlacement === undefined && previousWelcome
    ? before.welcomePlacement : raw.welcomePlacement;
  return normalizeExperienceBlueprint({
    ...raw, schemaVersion: EXPERIENCE_BLUEPRINT_VERSION, presentation, styling, components, sections, welcome, welcomePlacement,
  }, category);
}

function normalizeExperienceBlueprint(input, category) {
  const key = categoryKey(category);
  const defaults = defaultsForCategory(key);
  const options = categoryOptions(key);
  const raw = asPlainObject(input);
  const preset = enumValue(raw.preset, [defaults.preset], defaults.preset);
  const presentation = readPresentation(raw.presentation, key);
  const styling = readStyling(raw.styling, presentation);
  const components = readComponents(raw.components, presentation, key);
  const savedWelcome = readWelcome(raw, key);
  // Apply the default on read for pre-welcome and previously opted-out pages.
  // Never trust a placement detached from a recognized style or interpret a
  // future blueprint as if it were a current one.
  const welcome = savedWelcome ?? (raw.schemaVersion === undefined || raw.schemaVersion === EXPERIENCE_BLUEPRINT_VERSION
    ? defaults.welcome : undefined);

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
      // Older generic drafts may contain retail defaults. Ignore those
      // switches in the effective station view without editing the source.
      showOptions: key !== 'FUEL' && bool(raw.detail?.showOptions, defaults.detail.showOptions),
      showQuantity: key !== 'FUEL' && bool(raw.detail?.showQuantity, defaults.detail.showQuantity),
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
    ...(welcome ? { welcome } : {}),
    ...(savedWelcome && WELCOME_PLACEMENTS.includes(raw.welcomePlacement) ? { welcomePlacement: raw.welcomePlacement } : {}),
    ...(styling ? { styling } : {}),
    ...(components ? { components } : {}),
    ...(components && validSections(raw.sections) ? { sections: raw.sections } : {}),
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
