'use strict';

// =============================================================================
// A business's look in its portals.
//
// A business chooses how its portal looks: its colour, the paper tone, the
// rail, the corner shape, the backdrop and a woven band. The portal draws
// everything else from those (and checks contrast there). The choice is kept
// on the business profile, under businessMeta.portalLook, so every device of
// every person who works for the business sees the same look: GET
// /api/business/me already carries businessMeta to the owner and to staff.
//
// Only the look is written: the rest of businessMeta (permission templates,
// category fields, escrow protection, ...) is never read and written back
// here. One statement merges the key in, so a write to another key that lands
// at the same moment is not lost.
// =============================================================================

const { Prisma } = require('@prisma/client');

/** What each part of a look may be. The portal (src/lib/look/looks.js) offers exactly these. */
const PAPERS = ['warm', 'cool', 'stone', 'tinted'];
const RAILS = ['ink', 'tint', 'paper'];
const SHAPES = ['crisp', 'soft', 'round'];
const BACKDROPS = ['plain', 'glow', 'weave', 'grain'];
const FIELDS = ['preset', 'accent', 'paper', 'rail', 'shape', 'backdrop', 'weave'];

class PortalLookError extends Error {
    constructor(message, status = 400, code = 'PORTAL_LOOK_INVALID') {
        super(message);
        this.status = status;
        this.code = code;
    }
}

const oneOf = (value, allowed, name) => {
    if (!allowed.includes(value)) {
        throw new PortalLookError(`${name} must be one of: ${allowed.join(', ')}.`);
    }
    return value;
};

/**
 * A complete look, checked. Every field is required and nothing else is
 * accepted, so what is stored is always a look the portal can draw.
 *
 * @param {unknown} body
 * @returns {{ preset: string|null, accent: string, paper: string, rail: string, shape: string, backdrop: string, weave: boolean }}
 */
function parsePortalLook(body) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
        throw new PortalLookError('A look is an object.');
    }
    const extra = Object.keys(body).filter((k) => !FIELDS.includes(k));
    if (extra.length) {
        const named = extra.slice(0, 3).map((k) => String(k).slice(0, 40)).join(', ');
        throw new PortalLookError(`Unknown field: ${named}${extra.length > 3 ? ` and ${extra.length - 3} more` : ''}.`);
    }
    const missing = FIELDS.filter((k) => !(k in body));
    if (missing.length) throw new PortalLookError(`Missing: ${missing.join(', ')}.`);

    const { preset, accent, paper, rail, shape, backdrop, weave } = body;
    if (preset !== null && (typeof preset !== 'string' || !/^[a-z0-9-]{1,32}$/.test(preset))) {
        throw new PortalLookError('preset is the name of a ready-made look, or null.');
    }
    if (typeof accent !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(accent)) {
        throw new PortalLookError('accent is a colour written #rrggbb.');
    }
    if (typeof weave !== 'boolean') throw new PortalLookError('weave is true or false.');
    return {
        preset,
        accent: accent.toLowerCase(),
        paper: oneOf(paper, PAPERS, 'paper'),
        rail: oneOf(rail, RAILS, 'rail'),
        shape: oneOf(shape, SHAPES, 'shape'),
        backdrop: oneOf(backdrop, BACKDROPS, 'backdrop'),
        weave,
    };
}

/**
 * Keep a business's look. Merges businessMeta.portalLook in one statement.
 * Refuses (409) a business whose businessMeta is not an object, rather than
 * replacing whatever is there.
 */
async function savePortalLook(prisma, businessProfileId, look) {
    const json = JSON.stringify(look);
    const changed = await prisma.$executeRaw(Prisma.sql`
        UPDATE "BusinessProfile"
           SET "businessMeta" = COALESCE(NULLIF("businessMeta", 'null'::jsonb), '{}'::jsonb) || jsonb_build_object('portalLook', ${json}::jsonb),
               "updatedAt" = NOW()
         WHERE "id" = ${businessProfileId}
           AND ("businessMeta" IS NULL OR jsonb_typeof("businessMeta") IN ('object', 'null'))`);
    if (changed !== 1) await explainMiss(prisma, businessProfileId);
    return look;
}

/** Go back to the starting look: removes businessMeta.portalLook and nothing else. */
async function clearPortalLook(prisma, businessProfileId) {
    const changed = await prisma.$executeRaw(Prisma.sql`
        UPDATE "BusinessProfile"
           SET "businessMeta" = "businessMeta" - 'portalLook',
               "updatedAt" = NOW()
         WHERE "id" = ${businessProfileId}
           AND jsonb_typeof("businessMeta") = 'object'`);
    if (changed !== 1) {
        // No businessMeta at all means there was no look to remove: done.
        const row = await prisma.businessProfile.findUnique({ where: { id: businessProfileId }, select: { id: true, businessMeta: true } });
        if (!row) throw new PortalLookError('Business not found.', 404, 'BUSINESS_NOT_FOUND');
        if (row.businessMeta !== null && (typeof row.businessMeta !== 'object' || Array.isArray(row.businessMeta))) {
            throw new PortalLookError("This business's settings are in a shape the portal cannot change.", 409, 'BUSINESS_META_NOT_OBJECT');
        }
    }
    return null;
}

async function explainMiss(prisma, businessProfileId) {
    const row = await prisma.businessProfile.findUnique({ where: { id: businessProfileId }, select: { id: true } });
    if (!row) throw new PortalLookError('Business not found.', 404, 'BUSINESS_NOT_FOUND');
    throw new PortalLookError("This business's settings are in a shape the portal cannot add to.", 409, 'BUSINESS_META_NOT_OBJECT');
}

module.exports = {
    PAPERS, RAILS, SHAPES, BACKDROPS, FIELDS,
    PortalLookError, parsePortalLook, savePortalLook, clearPortalLook,
};
