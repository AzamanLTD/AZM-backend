'use strict';

const stickers = new Set(require('../assets/studio/fluent-v1/catalog.json').items.map(x => x.id));
const fixed = ['banner', 'categories', 'products'];
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const exact = (value, keys) => record(value) && keys.length === Object.keys(value).length &&
  keys.every(k => Object.prototype.hasOwnProperty.call(value, k));
const between = (n, min, max) => Number.isInteger(n) && n >= min && n <= max;
const color = s => typeof s === 'string' && /^#[0-9a-f]{6}$/i.test(s);
const id = s => typeof s === 'string' && /^[a-z0-9_-]{1,80}$/i.test(s);

// Only a merchant's active catalogue supplies the product, price and destination.
// Coordinates are percentages inside one clipped illustration, never page positions.
const transforms = ['sticker', 'x', 'y', 'size', 'opacity', 'blur', 'rotation'];
function studioImage(url) {
  return typeof url === 'string' && /^https:\/\/res\.cloudinary\.com\/[a-zA-Z0-9_-]+\/image\/upload\/v\d+\/azaman\/storefronts\/[a-zA-Z0-9_-]+\/[a-f0-9-]{36}\.webp$/.test(url);
}

function ownsArt(sections, businessId) {
  const cloud = process.env.CLOUDINARY_CLOUD_NAME;
  const owns = art => !art.image || (studioImage(art.image) &&
    art.image.startsWith('https://res.cloudinary.com/' + cloud + '/') &&
    art.image.includes('/azaman/storefronts/' + businessId + '/'));
  return (sections?.categoryArt || []).every(owns) &&
    (sections?.blocks || []).every(block => (block.layers || []).every(owns));
}

function validArt(a) {
  return (a.sticker === null || stickers.has(a.sticker)) &&
    between(a.x, 0, 100) && between(a.y, 0, 100) && between(a.size, 30, 250) &&
    between(a.opacity, 0, 100) && between(a.blur, 0, 10) && between(a.rotation, -180, 180);
}

function validLayers(list) {
  return Array.isArray(list) && list.length <= 5 &&
    list.every(a => {
      if (exact(a,[...transforms,'image'])) return validArt(a) && a.sticker === null && studioImage(a.image);
      if (exact(a, transforms)) return validArt(a);
      return exact(a, [...transforms, 'text', 'ink', 'face']) && validArt(a) &&
        a.sticker === null && typeof a.text === 'string' && a.text.trim().length > 0 &&
        a.text.length <= 48 && !/[\u0000-\u001f\u007f]/.test(a.text) && color(a.ink) &&
        ['sans', 'serif', 'poster'].includes(a.face);
    });
}

function validCategories(list) {
  if (!Array.isArray(list) || list.length > 40) return false;
  const names = new Set();
  for (const a of list) {
    const image = record(a) && Object.hasOwn(a, 'image');
    if ((image && (a.sticker !== null || !studioImage(a.image))) ||
        !exact(a, [...transforms, 'name', 'productId', 'fill', ...(image ? ['image'] : [])]) ||
        !validArt(a) || !id(a.productId) || !color(a.fill) ||
        typeof a.name !== 'string' || !a.name.trim() || a.name.length > 120 || names.has(a.name)) return false;
    names.add(a.name);
  }
  return true;
}

const forms = {
  "corners": ["classic", "soft", "square", "round"],
  "masthead": ["classic", "poster", "rule"], "hero": ["classic", "stories", "pair"], "detail": ["classic", "editorial", "poster"], "navigation": ["classic", "dock", "strip"],
  "card": [
    "classic",
    "alternating",
    "diner",
    "framed",
    "swipeStack",
    "swipeMosaic"
  ],
  "basket": [
    "classic",
    "ruled",
    "tray"
  ],
  "checkout": [
    "classic",
    "ledger",
    "panel"
  ],
  "receipt": [
    "classic",
    "ticket",
    "note"
  ],
  "discovery": [
    "classic",
    "portrait",
    "landscape",
    "square"
  ]
};

function validForms(value) {
  return record(value) && Object.entries(value).every(([k, v]) =>
    Object.hasOwn(forms, k) && forms[k].includes(v));
}

function validSections(value) {
  if (!record(value)) return false;
  const optional = ['calories', 'iconFill', 'frame', 'forms', 'categoryArt'].filter(k => Object.hasOwn(value, k));
  if (!exact(value, ['version', 'flow', 'price', 'paper', 'accent', 'blocks', ...optional]) ||
      (optional.includes('forms') && !validForms(value.forms)) ||
      (optional.includes('categoryArt') && !validCategories(value.categoryArt)) ||
      (optional.includes('calories') && typeof value.calories !== 'boolean') ||
      (optional.includes('iconFill') && value.iconFill !== null && !color(value.iconFill)) ||
      (optional.includes('frame') && !['default', 'square', 'round'].includes(value.frame)) ||
      value.version !== 1 || !['rail', 'wrap', 'list', 'text', 'capsules'].includes(value.flow) ||
      !['below', 'above', 'ticket'].includes(value.price) ||
      !(value.paper === null || color(value.paper)) || !(value.accent === null || color(value.accent)) ||
      !Array.isArray(value.blocks) || !between(value.blocks.length, 3, 11)) return false;
  const ids = new Set();
  for (const block of value.blocks) {
    if (!record(block) || !id(block.id) || ids.has(block.id)) return false;
    ids.add(block.id);
    if (fixed.includes(block.kind)) {
      if (block.id !== block.kind || !exact(block, ['kind', 'id'])) return false;
      continue;
    }
    const extra = ['layers','composition'].filter(k => Object.hasOwn(block, k));
    if ((extra.includes('composition') && !['split','reverse','poster'].includes(block.composition)) ||
        (extra.includes('layers') && !validLayers(block.layers)) || block.kind !== 'feature' || fixed.includes(block.id) ||
        !exact(block, ['kind', 'id', 'productId', 'fill', 'sticker', 'x', 'y', 'size', 'opacity', 'blur', ...extra]) ||
        !id(block.productId) || !color(block.fill) ||
        !(block.sticker === null || stickers.has(block.sticker)) ||
        !between(block.x, 0, 100) || !between(block.y, 0, 100) || !between(block.size, 30, 160) ||
        !between(block.opacity, 0, 100) || !between(block.blur, 0, 10)) return false;
  }
  return fixed.every(k => ids.has(k));
}

module.exports = { validSections, ownsArt, studioImage };
