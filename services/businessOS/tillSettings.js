'use strict';
// =============================================================================
// THE COUNTER TILL'S SWITCHES (2026-12-08)
//
// Which ways to pay a till offers, and why one is off. Three layers decide it:
//
//   • The platform (GlobalSettings, set by an admin on the Config page):
//       posCashTillEnabled   cash at the till
//       tillQrPayEnabled     Azaman pay by QR at the till
//     Paying by QR also needs nativeGhsPurchaseEnabled, the cedi purchase
//     switch the QR payment runs through (services/ghsStoreEscrowService):
//     with it off the customer could not pay, so the till must not offer it.
//   • The admin, for one business: businessMeta.adminTill.cashAllowed
//     (PATCH /api/admin/businesses/:bizId/till). Absent means allowed.
//   • The business itself: businessMeta.till.cash / .qr
//     (PATCH /api/business-os/pos/settings). Both default to on.
//
//   cash = posCashTillEnabled AND adminTill.cashAllowed !== false AND till.cash !== false
//   qr   = tillQrPayEnabled AND nativeGhsPurchaseEnabled AND till.qr !== false
//
// Anything that cannot answer (no settings row, a column not installed yet, an
// error) reads as off: a till is never opened by a failure.
// =============================================================================

const WHY = Object.freeze({
    OFF_PLATFORM: 'OFF_PLATFORM',
    OFF_ADMIN: 'OFF_ADMIN',
    OFF_BUSINESS: 'OFF_BUSINESS',
});

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

async function readFlag(client, field) {
    if (typeof client?.globalSettings?.findUnique !== 'function') return false;
    try {
        const row = await client.globalSettings.findUnique({ where: { id: 1 }, select: { [field]: true } });
        return row?.[field] === true;
    } catch {
        return false;
    }
}

/** The business's own and the admin's till switches, from businessMeta. */
async function readBusinessTill(client, businessProfileId) {
    if (!businessProfileId || typeof client?.businessProfile?.findUnique !== 'function') {
        return { till: {}, adminTill: {} };
    }
    const row = await client.businessProfile.findUnique({ where: { id: businessProfileId }, select: { businessMeta: true } });
    const meta = isPlainObject(row?.businessMeta) ? row.businessMeta : {};
    return {
        till: isPlainObject(meta.till) ? meta.till : {},
        adminTill: isPlainObject(meta.adminTill) ? meta.adminTill : {},
    };
}

/**
 * Everything the till needs to know about its payment methods.
 * `platformCashOpen` lets the caller fold in the till's own code and schema
 * gates (posOrderService.tillOpen), which also read posCashTillEnabled.
 */
async function resolveTill(client, businessProfileId, { platformCashOpen, platformReady = true } = {}) {
    const cashPlatform = platformCashOpen === undefined ? await readFlag(client, 'posCashTillEnabled') : platformCashOpen === true;
    const qrPlatform = platformReady
        && await readFlag(client, 'tillQrPayEnabled')
        && await readFlag(client, 'nativeGhsPurchaseEnabled');
    const { till, adminTill } = await readBusinessTill(client, businessProfileId);

    const adminCash = adminTill.cashAllowed !== false;
    const settings = { cash: till.cash !== false, qr: till.qr !== false };
    const allowed = { cash: cashPlatform && adminCash, qr: qrPlatform };

    let whyCash = null;
    if (!cashPlatform) whyCash = WHY.OFF_PLATFORM;
    else if (!adminCash) whyCash = WHY.OFF_ADMIN;
    else if (!settings.cash) whyCash = WHY.OFF_BUSINESS;

    let whyQr = null;
    if (!qrPlatform) whyQr = WHY.OFF_PLATFORM;
    else if (!settings.qr) whyQr = WHY.OFF_BUSINESS;

    const methods = [];
    if (whyCash === null) methods.push('CASH');
    if (whyQr === null) methods.push('AZAMAN_QR');
    return { methods, why: { cash: whyCash, qr: whyQr }, settings, allowed };
}

/**
 * Merge `patch` into businessMeta[key] in one statement, so a concurrent
 * write to another part of businessMeta is never lost. A businessMeta that is
 * not an object (NULL, or a stray array) starts again from {}.
 */
async function mergeBusinessMeta(client, businessProfileId, key, patch) {
    if (!['till', 'adminTill'].includes(key)) throw new Error(`Unsupported businessMeta key: ${key}`);
    const count = await client.$executeRawUnsafe(
        `UPDATE "BusinessProfile"
            SET "businessMeta" = jsonb_set(
                    CASE WHEN jsonb_typeof("businessMeta"::jsonb) = 'object' THEN "businessMeta"::jsonb ELSE '{}'::jsonb END,
                    $1::text[],
                    CASE WHEN jsonb_typeof("businessMeta"::jsonb -> $2) = 'object' THEN "businessMeta"::jsonb -> $2 ELSE '{}'::jsonb END || $3::jsonb,
                    true),
                "updatedAt" = now()
          WHERE "id" = $4`,
        [key], key, JSON.stringify(patch), businessProfileId,
    );
    return count;
}

module.exports = { WHY, resolveTill, readBusinessTill, readFlag, mergeBusinessMeta };
