'use strict';

const { parseGhsDecimal, BusinessPriceError } = require('./businessPriceService');
const { Prisma } = require('@prisma/client');

function numeric(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

// Decimal counterpart to numeric(): same tolerance (unparseable -> 0), but the
// value never passes through a JS double on its way to a money column.
function dec(value) {
  try {
    const parsed = new Prisma.Decimal(String(value ?? 0));
    return parsed.isFinite() ? parsed : new Prisma.Decimal(0);
  } catch (error) {
    return new Prisma.Decimal(0);
  }
}

function optionLabel(option) {
  if (option && typeof option === 'object') {
    return String(option.name ?? option.label ?? option.value ?? '').trim();
  }
  return String(option ?? '').trim();
}

function normalizedOptionList(options) {
  if (!Array.isArray(options)) return [];
  return options.map(option => ({
    id: option && typeof option === 'object' ? String(option.id ?? option.value ?? option.name ?? '') : optionLabel(option),
    name: optionLabel(option),
    priceDelta: numeric(option && typeof option === 'object' ? option.priceDelta : 0),
    // The exact path reads this rather than re-widening the rounded Number.
    priceDeltaText: String((option && typeof option === 'object' ? option.priceDelta : 0) ?? 0),
    // The option's cedi price change, when the business set one. Read only to
    // tell whether a selection changes a cedi price; nothing here charges it.
    priceDeltaGhs: option && typeof option === 'object' && option.priceDeltaGhs != null ? String(option.priceDeltaGhs) : null,
  })).filter(option => option.name);
}

function normalizeVariantGroups(raw) {
  if (Array.isArray(raw)) {
    const objectEntries = raw.filter(entry => entry && typeof entry === 'object');
    const isFlatOptionList = objectEntries.length > 0 && objectEntries.every(entry => !Array.isArray(entry.options) && !Array.isArray(entry.values));
    if (isFlatOptionList) {
      return [{ name: 'Size', required: true, options: normalizedOptionList(raw) }];
    }
    return raw.map((group, index) => ({
      name: String(group?.name ?? group?.id ?? `Variant ${index + 1}`).trim(),
      required: group?.required !== false,
      options: normalizedOptionList(group?.options ?? group?.values),
    })).filter(group => group.name);
  }
  if (!raw || typeof raw !== 'object') return [];
  return Object.entries(raw).map(([name, values]) => ({
    name: String(name).trim(),
    required: true,
    options: normalizedOptionList(values),
  })).filter(group => group.name);
}

function normalizeModifierGroups(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.map((group, index) => ({
    name: String(group?.name ?? group?.id ?? `Options ${index + 1}`).trim(),
    required: group?.required === true,
    maxSelection: Math.max(1, Math.floor(numeric(group?.maxSelection ?? group?.max ?? 1))),
    options: normalizedOptionList(group?.options ?? group?.values),
  })).filter(group => group.name);
}

function normalizeSelectionValue(value) {
  if (Array.isArray(value)) return value.map(item => String(item).trim()).filter(Boolean);
  if (value == null) return [];
  return String(value).split(',').map(item => item.trim()).filter(Boolean);
}

function selectionNames(selected, group) {
  // A variant has one choice. A comma inside its exact name is not a separator.
  if (typeof selected === 'string' && group && group.options.some(o => o.name === selected.trim())) {
    return [selected.trim()];
  }
  return normalizeSelectionValue(selected);
}

function validateConfiguredProduct(product, selected) {
  const selection = selected == null ? {} : selected;
  if (!selection || Array.isArray(selection) || typeof selection !== 'object') {
    return { error: 'variants must be an object keyed by option group.' };
  }

  const variants = normalizeVariantGroups(product.variants);
  const groups = normalizeModifierGroups(product.modifierGroups);
  const variantNames = new Set(variants.map(group => group.name));
  const modifierNames = new Set(groups.map(group => group.name));

  for (const key of Object.keys(selection)) {
    if (!variantNames.has(key) && key !== 'size' && key !== 'variant' && !modifierNames.has(key)) {
      return { error: `Unknown product option group: ${key}.` };
    }
  }

  for (const group of variants) {
    const isSizeGroup = group.name.toLowerCase() === 'size';
    const chosen = selectionNames(selection[group.name] ?? (isSizeGroup ? selection.size : selection.variant), group);
    if (group.required && chosen.length !== 1) return { error: `Variant option ${group.name} must be selected.` };
    if (!group.required && chosen.length === 0) continue;
    if (chosen.length > 1) return { error: `Variant option ${group.name} allows one selection.` };
    if (chosen.length && group.options.length > 0 && !group.options.some(option => option.name === chosen[0])) {
      return { error: `Invalid value for variant option ${group.name}.` };
    }
  }

  for (const group of groups) {
    const chosen = selectionNames(selection[group.name]);
    if (group.required && chosen.length === 0) return { error: `Required option ${group.name} must be selected.` };
    if (chosen.length > group.maxSelection) return { error: `Option group ${group.name} allows at most ${group.maxSelection} selections.` };
    for (const selectedName of chosen) {
      if (group.options.length > 0 && !group.options.some(option => option.name === selectedName)) return { error: `Invalid option for ${group.name}: ${selectedName}.` };
    }
  }

  return { error: null };
}

// The single traversal that decides what a configured item costs. Both the
// legacy Number contract and the exact Decimal contract read these components,
// so the two can never disagree about which options are charged.
function configuredPriceComponents(product, selected) {
  const parts = [dec(product.priceUsdc)];
  const selection = selected && typeof selected === 'object' ? selected : {};

  for (const group of normalizeVariantGroups(product.variants)) {
    const isSizeGroup = group.name.toLowerCase() === 'size';
    const chosen = selectionNames(selection[group.name] ?? (isSizeGroup ? selection.size : selection.variant), group);
    if (!chosen.length) continue;
    const option = group.options.find(candidate => candidate.name === chosen[0]);
    if (option) parts.push(dec(option.priceDeltaText ?? option.priceDelta));
  }

  for (const group of normalizeModifierGroups(product.modifierGroups)) {
    const chosen = new Set(selectionNames(selection[group.name]));
    for (const option of group.options) {
      if (chosen.has(option.name)) parts.push(dec(option.priceDeltaText ?? option.priceDelta));
    }
  }

  return parts;
}

function configuredUnitPrice(product, selected) {
  const total = configuredPriceComponents(product, selected)
    .reduce((sum, part) => sum.plus(part), new Prisma.Decimal(0));
  return Number(total.toFixed(6));
}

// Exact price for money paths: full precision, no Number, no 6dp ceiling.
function configuredUnitPriceExact(product, selected) {
  return configuredPriceComponents(product, selected)
    .reduce((sum, part) => sum.plus(part), new Prisma.Decimal(0));
}

function normalizedSelection(product, selected) {
  const input = selected && typeof selected === 'object' ? selected : {};
  const result = {};
  for (const group of normalizeVariantGroups(product.variants)) {
    const isSizeGroup = group.name.toLowerCase() === 'size';
    const chosen = selectionNames(input[group.name] ?? (isSizeGroup ? input.size : input.variant), group);
    if (chosen.length) result[group.name] = chosen[0];
  }
  for (const group of normalizeModifierGroups(product.modifierGroups)) {
    const chosen = [...new Set(selectionNames(input[group.name]))].sort();
    if (chosen.length) result[group.name] = chosen;
  }
  return result;
}

// The options a selection actually picks, each once, in catalogue order.
function selectedOptions(product, selected) {
  const selection = selected && typeof selected === 'object' ? selected : {};
  const picked = [];
  for (const group of normalizeVariantGroups(product.variants)) {
    const isSizeGroup = group.name.toLowerCase() === 'size';
    const chosen = selectionNames(selection[group.name] ?? (isSizeGroup ? selection.size : selection.variant), group);
    if (!chosen.length) continue;
    const option = group.options.find(candidate => candidate.name === chosen[0]);
    if (option) picked.push(option);
  }
  for (const group of normalizeModifierGroups(product.modifierGroups)) {
    const chosen = new Set(selectionNames(selection[group.name]));
    for (const option of group.options) {
      if (chosen.has(option.name)) picked.push(option);
    }
  }
  return picked;
}

// True when any picked option changes the price, in either currency. A cedi
// order uses this to refuse a selection it cannot price honestly: option
// deltas are USDC numbers, and a cedi delta (priceDeltaGhs) is not charged by
// any checkout yet.
function selectionChangesPrice(product, selected) {
  return selectedOptions(product, selected).some(option => (
    !dec(option.priceDeltaText ?? option.priceDelta).isZero()
    || (option.priceDeltaGhs != null && !dec(option.priceDeltaGhs).isZero())
  ));
}

// "Size: Large · Sauce: Pepper, Chilli" from a normalized selection. Put on the
// order line's name so every reader (merchant orders, receipts, notifications)
// shows what was chosen, not only readers of the variants snapshot.
function selectionLabel(selection) {
  return Object.entries(selection || {})
    .map(([group, value]) => `${group}: ${(Array.isArray(value) ? value : [value]).join(', ')}`)
    .join(' · ');
}

// The cedi price change of each picked option, for a cedi order. An option
// with its own cedi price change (priceDeltaGhs, exact 2dp, validated when the
// business saved it) adds that. An option with no cedi figure but a USDC price
// change cannot be priced honestly in cedis: { error: 'GHS_OPTION_PRICE_UNAVAILABLE' }.
// An option that changes neither adds nothing. Returns { error } or { deltas }.
function selectedGhsDeltas(product, selected) {
  const deltas = [];
  for (const option of selectedOptions(product, selected)) {
    if (option.priceDeltaGhs != null) {
      try {
        deltas.push(parseGhsDecimal(option.priceDeltaGhs, { field: 'priceDeltaGhs', allowNegative: true }));
      } catch (error) {
        if (!(error instanceof BusinessPriceError)) throw error;
        return { error: 'GHS_OPTION_PRICE_UNAVAILABLE', option: option.name };
      }
    } else if (!dec(option.priceDeltaText ?? option.priceDelta).isZero()) {
      return { error: 'GHS_OPTION_PRICE_UNAVAILABLE', option: option.name };
    }
  }
  return { error: null, deltas };
}

module.exports = {
  normalizeVariantGroups,
  selectedGhsDeltas,
  validateConfiguredProduct,
  selectionChangesPrice,
  selectionLabel,
  configuredUnitPrice,
  configuredUnitPriceExact,
  normalizedSelection,
};
