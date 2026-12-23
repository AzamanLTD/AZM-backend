'use strict';

// =============================================================================
// Tax on a cash sale (the till and the dine-in cash close): every default tax
// preset of the business, in a stable order, each in the sale's own currency.
//
//   • ALL default presets apply, oldest first (createdAt, then id). The sale
//     used to take only the oldest default (findFirst). The preset writer
//     keeps one default per business, so this differs only for older rows
//     with several defaults; it is ready for VAT and levies that stack.
//   • A PERCENTAGE preset is a rate and has no currency: it applies to every
//     sale.
//   • A FLAT preset is an amount. With a currency stated
//     (BusinessTaxPreset.currency) it applies only to a sale in that currency;
//     on any other sale it is returned as a tax line with `applied: false` and
//     the reason, never left out silently.
//   • A FLAT preset with NO currency stated (every preset written before the
//     column existed, and every one the portal writes until it has a field for
//     it) applies as it always did, in the sale's own currency. Its line says
//     so (`currencyAssumed: true`), in the response and in the ledger row.
//   • The arithmetic is the exact tax authority (utils/exactInvoiceMath), no
//     floats. A cedi sale settles to the pesewa: each applied line is rounded
//     HALF_UP to 2dp and the tax total is the sum of those lines, so the lines
//     on a receipt always add up to the tax charged. A USDC sale keeps the
//     authority's 8dp lines.
// =============================================================================

const { Prisma } = require('@prisma/client');
const { computeTaxLinesExact, toFixed8 } = require('../../utils/exactInvoiceMath');

const TAX_NOT_APPLIED = Object.freeze({
    // A flat amount stated in a currency other than the sale's.
    OTHER_CURRENCY: 'FLAT_TAX_OTHER_CURRENCY',
});

const DEFAULT_PRESET_ORDER = Object.freeze([{ createdAt: 'asc' }, { id: 'asc' }]);
const GHS_DP = 2;

const normalizeCurrency = (value) => (value == null || value === '' ? null : String(value).trim().toUpperCase());

/**
 * The business's default presets, oldest first. A client without the model
 * (unit and compatibility adapters that predate it) has no configured tax;
 * a real Prisma transaction always has it.
 */
async function loadDefaultTaxPresets(client, businessProfileId) {
    const delegate = client && client.businessTaxPreset;
    if (!delegate || typeof delegate.findMany !== 'function') return [];
    const rows = await delegate.findMany({
        where: { businessProfileId, isDefault: true },
        orderBy: DEFAULT_PRESET_ORDER,
        select: { id: true, name: true, type: true, value: true, currency: true },
    });
    return Array.isArray(rows) ? rows : [];
}

const notAppliedMessage = (preset, saleCurrency) => `'${preset.name}' is a flat amount in ${normalizeCurrency(preset.currency)}, so it was not applied to this ${saleCurrency} sale.`;

/**
 * Tax for one sale.
 *
 * @param {object[]} presets  default presets, in the order to apply them
 * @param {Prisma.Decimal} subtotal
 * @param {'GHS'|'USDC'} currency  the sale's currency
 * @returns {{ taxTotal: Prisma.Decimal, lines: object[] }} `lines` holds every
 *   preset in order: applied ones with their exact `computedAmount` (and
 *   `currencyAssumed: true` for a flat one with no currency), and the ones not
 *   applied with `applied: false`, `reason` and `message`.
 */
function computeSaleTax(presets, subtotal, currency) {
    const saleCurrency = normalizeCurrency(currency);
    if (saleCurrency !== 'GHS' && saleCurrency !== 'USDC') throw new Error(`Unsupported sale currency for tax: ${currency}`);
    const lines = [];
    let taxTotal = new Prisma.Decimal(0);
    for (const preset of presets || []) {
        const presetCurrency = normalizeCurrency(preset.currency);
        if (preset.type === 'FLAT' && presetCurrency !== null && presetCurrency !== saleCurrency) {
            lines.push({
                name: String(preset.name || '').trim().slice(0, 100),
                type: preset.type,
                value: new Prisma.Decimal(String(preset.value)),
                currency: presetCurrency,
                applied: false,
                reason: TAX_NOT_APPLIED.OTHER_CURRENCY,
                message: notAppliedMessage(preset, saleCurrency),
            });
            continue;
        }
        // One preset at a time through the exact authority: it validates the
        // type and value and computes the line exactly (8dp HALF_UP).
        const [line] = computeTaxLinesExact([{ name: preset.name, type: preset.type, value: preset.value }], subtotal).taxLines;
        const computedAmount = saleCurrency === 'GHS'
            ? line.computedAmount.toDecimalPlaces(GHS_DP, Prisma.Decimal.ROUND_HALF_UP)
            : line.computedAmount;
        taxTotal = taxTotal.plus(computedAmount);
        lines.push({
            ...line,
            computedAmount,
            currency: presetCurrency,
            applied: true,
            // A flat amount with no currency, charged in this sale's currency.
            ...(preset.type === 'FLAT' && presetCurrency === null ? { currencyAssumed: true } : {}),
        });
    }
    return { taxTotal, lines };
}

/** Load the business's defaults and compute the sale's tax in one step. */
async function computeDefaultSaleTax(client, businessProfileId, subtotal, currency) {
    return computeSaleTax(await loadDefaultTaxPresets(client, businessProfileId), subtotal, currency);
}

const assumed = (l) => (l.currencyAssumed ? { currencyAssumed: true } : {});

/** The applied lines, as the ledger has always recorded them, plus the preset's currency. */
const appliedLinesForLedger = (lines) => lines.filter((l) => l.applied)
    .map((l) => ({ name: l.name, type: l.type, value: l.value.toString(), currency: l.currency, ...assumed(l), computedAmount: toFixed8(l.computedAmount) }));

/** The lines that were not applied, for the ledger row: why each one. */
const notAppliedLinesForLedger = (lines) => lines.filter((l) => !l.applied)
    .map((l) => ({ name: l.name, type: l.type, value: l.value.toString(), currency: l.currency, reason: l.reason }));

const dpFor = (currency) => (normalizeCurrency(currency) === 'GHS' ? GHS_DP : 8);

/**
 * Every line as the response states it: amounts are exact decimal strings in
 * the sale's currency (2dp for cedis, 8dp for USDC), and a line that was not
 * applied has no amount and says why.
 */
function taxLinesForResponse(lines, currency) {
    const dp = dpFor(currency);
    return lines.map((l) => (l.applied
        ? { name: l.name, type: l.type, value: l.value.toString(), currency: l.currency, ...assumed(l), applied: true, amount: l.computedAmount.toFixed(dp) }
        : { name: l.name, type: l.type, value: l.value.toString(), currency: l.currency, applied: false, amount: null, reason: l.reason, message: l.message }));
}

/**
 * The tax lines of a committed sale, rebuilt from its ledger row (applied
 * lines first, then those not applied). null when the row recorded none: a
 * sale written before the lines were recorded.
 */
function taxLinesFromLedger(metadata, currency) {
    if (!metadata || !Array.isArray(metadata.taxLines)) return null;
    const saleCurrency = normalizeCurrency(currency);
    const dp = dpFor(currency);
    const applied = metadata.taxLines.map((l) => ({
        name: l.name, type: l.type, value: String(l.value), currency: l.currency ?? null, ...assumed(l),
        applied: true, amount: new Prisma.Decimal(String(l.computedAmount)).toFixed(dp),
    }));
    const notApplied = (Array.isArray(metadata.taxLinesNotApplied) ? metadata.taxLinesNotApplied : []).map((l) => ({
        name: l.name, type: l.type, value: String(l.value), currency: l.currency ?? null,
        applied: false, amount: null, reason: l.reason, message: notAppliedMessage(l, saleCurrency),
    }));
    return [...applied, ...notApplied];
}

module.exports = {
    TAX_NOT_APPLIED,
    DEFAULT_PRESET_ORDER,
    loadDefaultTaxPresets,
    computeSaleTax,
    computeDefaultSaleTax,
    appliedLinesForLedger,
    notAppliedLinesForLedger,
    taxLinesForResponse,
    taxLinesFromLedger,
};
