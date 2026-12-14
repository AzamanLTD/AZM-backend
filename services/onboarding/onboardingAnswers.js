'use strict';
// =============================================================================
// What a new customer tells us while onboarding (14 Dec 2026): how they heard
// about Azaman, and which verticals they will use first. Pure parsing; the
// controller saves only what passes and answers with what the database holds.
// =============================================================================

// How did you hear about Azaman? Codes, never free text (free text only rides
// along as howHeardDetail, with OTHER). NO_ANSWER records "I'd rather not say"
// as a neutral answer, not an error.
const HOW_HEARD = Object.freeze([
    'FRIEND_OR_FAMILY', 'CREATOR', 'BUSINESS', 'SOCIAL_AD', 'MEDIA_OR_EVENT', 'OTHER', 'NO_ANSWER',
]);
const HOW_HEARD_DETAIL_MAX = 80;

// The five verticals, and nothing else. HOSPITALITY is how the server names Stay.
const VERTICALS = Object.freeze(['EAT', 'SHOP', 'STAY', 'RIDE', 'FUEL']);
const VERTICAL_ALIASES = Object.freeze({ HOSPITALITY: 'STAY' });
// What old app builds sent before the five verticals were decided. Not stored,
// not an error: an old build must still be able to finish onboarding.
const LEGACY_USE_CASES = Object.freeze(['P2P', 'P2P_TRADING', 'P2P TRADING', 'SUSU', 'SUSU_SAVINGS', 'SUSU SAVINGS', 'REMITTANCES', 'REMITTANCE']);

const clean = (s) => String(s).trim().toUpperCase().replace(/\s+/g, ' ');

function parseVerticals(input) {
    const list = Array.isArray(input) ? input : [input];
    const picked = [];
    const ignored = [];
    const unknown = [];
    for (const raw of list) {
        if (typeof raw !== 'string' || !raw.trim()) { unknown.push(raw); continue; }
        const c = clean(raw);
        const v = VERTICAL_ALIASES[c] || c;
        if (VERTICALS.includes(v)) { if (!picked.includes(v)) picked.push(v); }
        else if (LEGACY_USE_CASES.includes(c)) ignored.push(raw);
        else unknown.push(raw);
    }
    return { picked, ignored, unknown };
}

/**
 * Read the onboarding answers from a request body.
 * @returns {{data: object, errors: string[], ignored: string[]}} data holds only
 *   the columns to write (howHeard, howHeardDetail, onboardingInterests).
 */
function parseOnboardingAnswers(body) {
    const b = body && typeof body === 'object' ? body : {};
    const data = {};
    const errors = [];
    const ignored = [];

    if (b.howHeard !== undefined && b.howHeard !== null) {
        const code = typeof b.howHeard === 'string' ? clean(b.howHeard).replace(/ /g, '_') : '';
        if (!HOW_HEARD.includes(code)) {
            errors.push(`howHeard must be one of ${HOW_HEARD.join(', ')}.`);
        } else {
            data.howHeard = code;
            // The free text goes with OTHER only; any other answer clears it.
            let detail = null;
            if (code === 'OTHER' && typeof b.howHeardDetail === 'string') {
                // eslint-disable-next-line no-control-regex
                const t = b.howHeardDetail.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
                if (t.length > HOW_HEARD_DETAIL_MAX) errors.push(`howHeardDetail must be ${HOW_HEARD_DETAIL_MAX} characters or fewer.`);
                else if (t) detail = t;
            }
            data.howHeardDetail = detail;
        }
    }

    // primaryUseCase (one) and interests (many) both name verticals.
    const source = b.interests !== undefined && b.interests !== null ? b.interests : b.primaryUseCase;
    if (source !== undefined && source !== null) {
        const { picked, ignored: old, unknown } = parseVerticals(source);
        ignored.push(...old);
        if (unknown.length) errors.push(`primaryUseCase and interests must name only ${VERTICALS.join(', ')}.`);
        else if (picked.length) data.onboardingInterests = picked;
    }
    return { data, errors, ignored };
}

// The answers as the app reads them, from the saved row.
function answersFromRow(row) {
    const interests = Array.isArray(row.onboardingInterests) ? row.onboardingInterests.filter((v) => VERTICALS.includes(v)) : null;
    return {
        howHeard: row.howHeard ?? null,
        howHeardDetail: row.howHeardDetail ?? null,
        primaryUseCase: interests && interests.length ? interests[0] : null,
        interests,
    };
}

module.exports = { HOW_HEARD, HOW_HEARD_DETAIL_MAX, VERTICALS, parseOnboardingAnswers, answersFromRow };
