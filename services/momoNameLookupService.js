'use strict';

const logger = require('../src/config/logger');
const { MoolreNameLookup } = require('./moolreNameLookup');

// A name check moves no funds. Use the independent Shop lookup contract.
class MomoNameLookupService {
    constructor(lookup = new MoolreNameLookup()) {
        this.lookup = lookup;
    }

    get mode() {
        const production = process.env.NODE_ENV === 'production';
        return this.lookup.isOn() && (!production || this.lookup.baseUrl === 'https://api.moolre.com')
            ? 'LIVE' : 'OFF';
    }

    async resolveName({ provider, phoneNumber }) {
        if (this.mode !== 'LIVE') return { ok: false, message: 'Name lookup is unavailable.' };
        const normalisedPhone = this._normalize(phoneNumber);
        if (!normalisedPhone) {
            return { ok: false, message: 'Invalid phone number format.' };
        }

        // Canonical provider key (VALIDATE_CHANNEL_MAP uses these as keys).
        const network = this._canonicalNetwork(provider);
        if (!network) {
            return { ok: false, message: `Unsupported provider "${provider}". Use MTN, TELECEL, or AIRTELTIGO.` };
        }

        try {
            const name = await this.lookup.nameOn({
                receiver: normalisedPhone,
                channel: network,
            });

            if (!name) {
                return { ok: false, message: 'Account not found on this network. Check the number and provider.' };
            }

            return { ok: true, name, msisdn: normalisedPhone, provider: network };
        } catch (err) {
            logger.warn('[MomoNameLookupService] Name lookup unavailable');
            // Return a user-friendly message — do not expose raw API internals to the client.
            const friendly = err.message?.includes('status 0')
                ? 'Number not found on this network. Check the number and provider.'
                : 'Could not verify account. Please try again.';
            return { ok: false, message: friendly };
        }
    }

    // ── Helpers ──────────────────────────────────────────────────────────────

    /** Normalise to local format (0XXXXXXXXX) or return null. */
    _normalize(input) {
        if (typeof input !== 'string') return null;
        const digits = input.replace(/[\s()+-]/g, '').replace(/^233(?=\d{9}$)/, '0');
        return /^0[235]\d{8}$/.test(digits) ? digits : null;
    }

    /** Map any accepted provider variant to MoolreCollectionService's canonical key. */
    _canonicalNetwork(provider) {
        if (typeof provider !== 'string') return null;
        const map = {
            MTN:       'MTN',
            TELECEL:   'TELECEL',     // Telecel Ghana (formerly Vodafone) → channel 6
            VODAFONE:  'TELECEL',     // LEGACY ALIAS — Vodafone rebranded to Telecel
            AIRTELTIGO:'AIRTELTIGO',  // channel 7
            AT:        'AIRTELTIGO',
            // Legacy form strings coming from the saved-momo add sheet
            MTN_MOMO:        'MTN',
            TELECEL_CASH:    'TELECEL',
            VODAFONE_CASH:   'TELECEL',  // LEGACY ALIAS
            AIRTELTIGO_CASH: 'AIRTELTIGO',
        };
        return map[provider.toUpperCase().replace(/[^A-Z_]/g, '')] ?? null;
    }
}

module.exports = { MomoNameLookupService };
