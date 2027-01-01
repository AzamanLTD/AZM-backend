'use strict';
// =============================================================================
// The outside services Azaman depends on, for the admin System page.
//
// Says only whether each one is set up, in which mode, and when it last worked
// or failed. A setting is read to see that it is there; its value never leaves
// this file. Nothing here calls a provider.
// =============================================================================
const activity = require('./providerActivity');
const { safeError } = require('./safeError');

const has = (...names) => names.every((name) => Boolean(String(process.env[name] || '').trim()));
const lower = (name) => String(process.env[name] || '').trim().toLowerCase();

/**
 * @typedef {{ configured: boolean|null, mode?: string|null, service?: string|null, reason?: string|null }} Setup
 */

const live = (mode, service) => ({ configured: true, mode, service, reason: null });
const missing = (reason, service = null) => ({ configured: false, mode: null, service, reason });

function moolre() {
    if (!has('MOOLRE_API_USER', 'MOOLRE_API_KEY')) return missing('The Moolre account details are not set on the server.', 'Moolre');
    if (process.env.MOOLRE_PROVIDER !== 'LIVE') return missing('Moolre is not switched on, so no real money request is sent.', 'Moolre');
    const production = ['production', 'prod'].includes(process.env.MOOLRE_ENV);
    return live(production ? 'live' : 'sandbox', 'Moolre');
}

/** The other direction: Moolre telling this server how a payment ended. */
function moolreMessages() {
    return has('MOOLRE_WEBHOOK_SECRET')
        ? live('live', 'Moolre')
        : missing('The Moolre signing secret is not set, so news of payments is refused.', 'Moolre');
}

const SMS_PROBLEMS = {
    SMS_PROVIDER_MISCONFIGURED: 'No working SMS service is set, so phone codes cannot be sent.',
    MOCK_PROVIDER: 'SMS is in test mode here: nothing is sent.',
    SMS_PROVIDER_UNSUPPORTED: 'The chosen SMS service is not one this server can use.',
    ARKESEL_KEY_MISSING: 'Arkesel is chosen for SMS but its key is not set.',
    ARKESEL_SENDER_MISSING: 'Arkesel is chosen for SMS but no sender name is set.',
    OTP_HASH_SECRET_MISSING: 'An SMS service is set, but the server secret that protects phone codes (OTP_HASH_SECRET) is not.',
    OTP_STORE_UNAVAILABLE: 'An SMS service is set, but phone codes have nowhere to be kept: Redis is set and could not be used.',
};

/** The SMS service already knows whether it can deliver a code; ask it rather than judge again. */
function sms({ smsService }) {
    if (!smsService) return { configured: null, reason: 'The SMS service did not start.' };
    const service = { moolre: 'Moolre', arkesel: 'Arkesel' }[smsService.provider] || null;
    const { available, reason } = smsService.unlockDeliverability();
    return available ? live('live', service) : missing(SMS_PROBLEMS[reason] || 'SMS cannot be sent from this server.', service);
}

function email() {
    if (has('RESEND_API_KEY')) return live('live', 'Resend');
    if (has('SENDGRID_API_KEY')) return live('live', 'SendGrid');
    return missing('No email service is set, so emails are written to the log and never sent.');
}

function push() {
    let ready = false;
    try { ready = require('../../utils/firebaseService').isPushReady(); } catch (_) { /* not set up */ }
    return ready ? live('live', 'Firebase') : missing('Firebase did not start: its account file is missing or not valid.', 'Firebase');
}

function storage() {
    return has('CLOUDINARY_CLOUD_NAME', 'CLOUDINARY_API_KEY', 'CLOUDINARY_API_SECRET')
        ? live('live', 'Cloudinary')
        : missing('Uploads go to the server\'s own disk and are lost at the next deploy.', 'Cloudinary');
}

function identity() {
    const name = lower('KYC_PROVIDER');
    if (!['live', 'dojah'].includes(name)) return missing('No identity service is chosen, so checks cannot be completed.');
    if (!has('DOJAH_APP_ID') || !(has('DOJAH_PRIVATE_KEY') || has('DOJAH_SECRET_KEY'))) return missing('Dojah is chosen but its account details are not set.', 'Dojah');
    const address = process.env.DOJAH_SANDBOX_BASE_URL || process.env.DOJAH_BASE_URL || '';
    return live(!address || /sandbox/i.test(address) ? 'sandbox' : 'live', 'Dojah');
}

function errors() {
    return has('SENTRY_DSN') ? live('live', 'Sentry') : missing('Server errors are not being collected anywhere.', 'Sentry');
}

/** How full the picture store is, as it said itself. */
function storeSays() {
    const usage = require('../../services/cloudinaryService').lastStoreUsage?.();
    if (!usage) return null;
    const kept = usage.bytes === null ? null : usage.bytes >= 1e9 ? `${(usage.bytes / 1e9).toFixed(1)} GB kept.` : `${Math.ceil(usage.bytes / 1e6)} MB kept.`;
    const month = usage.usedPct === null ? null : `${Math.round(usage.usedPct * 10) / 10}% of this month's allowance is used.`;
    return [kept, month].filter(Boolean).join(' ') || null;
}

const UNUSED = 'Not used since the server started.';
const UNTRACKED = 'The server does not record when this was last used.';

const LIST = [
    { key: 'collections', label: 'Money in', setup: moolre, tracked: true },
    { key: 'payouts', label: 'Money out', setup: moolre, tracked: true },
    { key: 'moolreMessages', label: 'Payment news from Moolre', setup: moolreMessages, tracked: true },
    { key: 'sms', label: 'SMS', setup: sms, tracked: true },
    { key: 'email', label: 'Email', setup: email, tracked: true },
    { key: 'push', label: 'Push notifications', setup: push, tracked: true },
    { key: 'storage', label: 'Photo and file storage', setup: storage, tracked: true },
    { key: 'identity', label: 'Identity checks', setup: identity, tracked: false },
    { key: 'errors', label: 'Error reports', setup: errors, tracked: false },
    // The app draws its own maps from its own tile key; this server calls no map service.
    { key: 'maps', label: 'Maps', setup: () => ({ configured: null, mode: null, service: null, reason: 'Maps load inside the app. The server does not call a map service, so it cannot tell.' }), tracked: false },
];

const time = (value) => {
    if (value === null || value === undefined || value === '') return null;
    const at = new Date(/^\d+$/.test(String(value)) ? Number(value) : value);
    return Number.isNaN(at.getTime()) ? null : at.toISOString();
};

/** The payout failover service keeps its own record; read it in the same shape. */
async function payoutRecord(failover) {
    if (!failover) return null;
    const records = Object.values(await failover.getHealthStatus() || {});
    const rows = records.filter((row) => row && typeof row === 'object' && !Array.isArray(row));
    if (!rows.length) return null;
    // Only a later success from the same service can resolve its failure.
    const failing = rows.filter((row) => {
        const at = time(row.lastFailureAt);
        return row.healthy === false || (at && at >= (time(row.lastSuccessAt) || ''));
    });
    const incomplete = rows.length !== records.length || rows.some((row) =>
        (typeof row.healthy !== 'boolean' && !row.lastFailureAt && !row.lastSuccessAt) ||
        (row.lastFailureAt != null && !time(row.lastFailureAt)) ||
        (row.lastSuccessAt != null && !time(row.lastSuccessAt)));
    if (!failing.length && incomplete) return null;
    const evidence = failing.length ? failing : rows;
    const latest = (field) => evidence.map((row) => time(row[field])).filter(Boolean).sort().pop() || null;
    const lastFailureAt = latest('lastFailureAt');
    const failed = evidence.find((row) => lastFailureAt && time(row.lastFailureAt) === lastFailureAt);
    return {
        failing: failing.length > 0,
        lastSuccessAt: latest('lastSuccessAt'), lastFailureAt,
        lastError: failed && failed.lastError ? safeError(failed.lastError) : null,
    };
}

function stateOf(setup, record) {
    if (setup.configured === null) return 'unknown';
    if (!setup.configured) return 'not_set_up';
    if (record?.failing) return 'failing';
    if (!record || (!record.lastSuccessAt && !record.lastFailureAt)) return 'unused';
    return record.lastFailureAt && record.lastFailureAt >= (record.lastSuccessAt || '') ? 'failing' : 'working';
}

/** @param {{ failover?: any, smsService?: any, record?: { read: (name: string) => any, since: string } }} deps */
async function listProviders({ failover = null, smsService = null, record = activity } = {}) {
    const items = await Promise.all(LIST.map(async ({ key, label, setup, tracked }) => {
        const found = setup({ smsService });
        const seen = !tracked ? null : key === 'payouts' ? await payoutRecord(failover).catch(() => null) : record.read(key);
        const unavailable = key === 'payouts' && found.configured && !seen;
        const state = unavailable ? 'unknown' : stateOf(found, seen);
        return {
            key, label, state,
            configured: found.configured, mode: found.mode || null, service: found.service || null,
            lastSuccessAt: seen ? seen.lastSuccessAt : null,
            lastFailureAt: seen ? seen.lastFailureAt : null,
            lastError: seen ? seen.lastError : null,
            reason: found.reason ||
                (unavailable ? 'Payout health could not be checked.' : null) ||
                (seen?.failing ? 'At least one payout service needs attention.' : null) ||
                (state === 'working' && key === 'storage' ? storeSays() : null) ||
                (state === 'unused' ? (tracked ? UNUSED : UNTRACKED) : null),
        };
    }));
    return { since: record.since, items };
}

module.exports = { listProviders };
