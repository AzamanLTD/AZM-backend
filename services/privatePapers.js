// services/privatePapers.js
// =============================================================================
// Identity and business papers: the private door of the upload service.
//
// A paper (ID card, selfie, proof of address, business registration) is stored
// where no plain address opens it. What a row keeps is a name only we can use:
//
//     paper:<image|raw>:<ending>:azaman/private/<person>/<uuid>
//
// It is opened by asking for the RECORD it belongs to, never for a file:
//
//     application:<id>:front | back | selfie | address
//     business:<document id>
//     residency:<person id>
//     user:<person id>:front | back
//
// The person whose paper it is may open it, and staff who may decide on
// identity checks. Each opening gives an address that ends after five minutes
// and leaves a row in the audit log. No row, no paper.
//
// A row may also hold a web address. It is opened through the same door, so
// staff see no difference (scripts/move-old-papers.js gives it a name).
// =============================================================================
'use strict';

const { randomUUID, createHmac, timingSafeEqual } = require('node:crypto');
const logger = require('../src/config/logger');
const store = require('./cloudinaryService');
const rbac = require('../controllers/adminRbacController');
const { cleanUpload, UploadRefused } = require('./uploadCleaner');
const { inOurStore } = require('./ourMedia');
const { audit } = require('../utils/audit');
const { adminDoorClosed } = require('./signIn/door');

const OPEN_FOR_MS = 5 * 60 * 1000;
const PREFIX = 'azaman/private';

// Which column holds which paper.
const APPLICATION = { front: 'idImageFront', back: 'idImageBack', selfie: 'selfieWithId', address: 'proofOfAddress' };
const PERSON = { front: 'idImageFront', back: 'idImageBack' };
const FIVE_MINUTES = () => new Date(Date.now() + OPEN_FOR_MS);

class PaperError extends Error {
    constructor(status, code, message) {
        super(message);
        this.name = 'PaperError';
        this.status = status;
        this.code = code;
    }
}

const notSetUp = () => new PaperError(503, 'PAPERS_NOT_SET_UP', 'Papers cannot be saved or opened right now. Try again later.');
const notFound = () => new PaperError(404, 'PAPER_NOT_FOUND', 'This paper was not found.');
const outside = () => new PaperError(400, 'OUTSIDE_ADDRESS', 'Upload the paper in Azaman. An address of another website cannot be used here.');
const badPaper = () => new PaperError(400, 'INVALID_PAPER', 'This paper could not be read. Send a photo or a PDF.');

function requireStore() {
    if (store.canKeepPrivately()) return;
    logger.error('[privatePapers] refused: CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY and CLOUDINARY_API_SECRET must all be set');
    throw notSetUp();
}

// ── The name a row keeps ────────────────────────────────────────────────────

const nameOf = ({ resourceType, format, publicId }) => `paper:${resourceType}:${format || ''}:${publicId}`;

function readName(value) {
    const match = /^paper:(image|raw):([a-z0-9]*):(azaman\/private\/(\d+)\/[a-f0-9-]{36}(?:\.pdf)?)$/.exec(String(value || ''));
    return match && { resourceType: match[1], format: match[2] || null, publicId: match[3], personId: Number(match[4]) };
}

const placeFor = (personId, pdf) => {
    if (!Number.isInteger(personId) || personId <= 0) throw new Error('a paper needs its person');
    return `${PREFIX}/${personId}/${randomUUID()}${pdf ? '.pdf' : ''}`;
};

// ── Keeping ─────────────────────────────────────────────────────────────────

/** Stores one uploaded file as a private paper of this person. Answers its name. */
async function keepPaper(file, personId) {
    requireStore();
    const bytes = file?.buffer;
    if (!Buffer.isBuffer(bytes) || bytes.length === 0) throw badPaper();
    if (bytes.toString('latin1', 0, 5) === '%PDF-') {
        const publicId = placeFor(personId, true);
        await store.storePrivately(bytes, { publicId, resourceType: 'raw' });
        return nameOf({ resourceType: 'raw', format: 'pdf', publicId });
    }
    let clean;
    try {
        clean = await cleanUpload({ buffer: bytes, mimetype: file.mimetype });
    } catch (err) {
        if (err instanceof UploadRefused) throw badPaper();
        throw err;
    }
    if (!clean.mimetype?.startsWith('image/') || !clean.extension) throw badPaper(); // a film
    const publicId = placeFor(personId, false);
    const stored = await store.storePrivately(clean.buffer, { publicId, resourceType: 'image', ...clean.transform });
    return nameOf({ resourceType: 'image', format: stored.format || clean.extension.slice(1), publicId });
}

/** Copies a file that is already in our own picture store into the private one. */
async function copyToPrivate(address, personId) {
    const old = inOurStore(address);
    if (!old || old.resourceType === 'video') throw outside();
    requireStore();
    const pdf = old.format === 'pdf' || /\.pdf$/i.test(old.publicId);
    const publicId = placeFor(personId, pdf);
    const from = store.privateLink({ ...old, type: 'upload' }, FIVE_MINUTES());
    let stored;
    try {
        stored = await store.storePrivately(from, {
            publicId, resourceType: pdf ? 'raw' : 'image',
            ...(pdf ? {} : { transformation: [{ flags: 'force_strip' }] }),
        });
    } catch (err) {
        logger.error({ err }, '[privatePapers] a paper could not be copied');
        throw new PaperError(502, 'PAPER_NOT_SAVED', 'This paper could not be saved. Upload it again.');
    }
    return nameOf({ resourceType: pdf ? 'raw' : 'image', format: pdf ? 'pdf' : stored.format || old.format, publicId });
}

/**
 * What a person sends as the address of their paper, turned into the name to
 * keep. Takes a paper they uploaded here, or an address in our own picture
 * store, which is copied. Everything else is refused.
 */
async function acceptPaper(value, personId) {
    if (value === undefined || value === null || value === '') return null;
    if (typeof value !== 'string') throw outside();
    const text = value.trim();
    if (text.startsWith('paper:')) {
        // Someone else's paper is answered like one that does not exist.
        if (readName(text)?.personId !== personId) throw notFound();
        return text;
    }
    return copyToPrivate(text, personId);
}

// Folders of the picture store that only ever hold papers.
const PAPER_FOLDERS = ['azaman-kyb/', 'azaman/business/kyb/', 'azaman/vendor-docs/', 'azaman/kyc/', 'azaman/proof-of-residency/'];

/**
 * Removes the first copy of a paper that was copied, once no row names it any
 * more. Only from the folders of papers: another picture sent as a paper stays
 * where it is. Never throws. True when it asked for the removal.
 */
async function dropFirstCopy(prisma, address) {
    const old = inOurStore(address);
    if (!old || !PAPER_FOLDERS.some((folder) => old.publicId.startsWith(folder))) return false;
    try {
        const named = await Promise.all([
            prisma.businessVerificationDocument.count({ where: { documentUrl: address } }),
            prisma.vendorApplication.count({ where: { OR: Object.values(APPLICATION).map((column) => ({ [column]: address })) } }),
            prisma.user.count({ where: { OR: ['idImageFront', 'idImageBack', 'proofOfResidencyUrl'].map((column) => ({ [column]: address })) } }),
        ]);
        if (named.some((n) => n > 0)) return false;
        await store.deleteFromCloudinary(old.publicId, old.resourceType);
        return true;
    } catch (err) {
        logger.error({ err }, '[privatePapers] the first copy of a paper was kept');
        return false;
    }
}

// ── Finding the record ──────────────────────────────────────────────────────

const has = (sides, side) => Object.prototype.hasOwnProperty.call(sides, side);

/** { value, personId, area } of the paper a record name points at, or null. */
async function findPaper(prisma, of) {
    const [area, id, side, ...rest] = String(of || '').split(':');
    if (!id || id.length > 64 || rest.length) return null;
    if (area === 'application' && has(APPLICATION, side)) {
        const row = await prisma.vendorApplication.findUnique({ where: { id }, select: { userId: true, [APPLICATION[side]]: true } });
        return row && { value: row[APPLICATION[side]], personId: row.userId, area };
    }
    if (area === 'business' && side === undefined) {
        const row = await prisma.businessVerificationDocument.findUnique({
            where: { id }, select: { documentUrl: true, businessProfile: { select: { userId: true } } },
        });
        return row && { value: row.documentUrl, personId: row.businessProfile?.userId ?? null, area };
    }
    const personId = /^[1-9]\d{0,9}$/.test(id) ? Number(id) : null;
    if (!personId || personId > 2147483647) return null;
    const column = area === 'residency' && side === undefined ? 'proofOfResidencyUrl'
        : area === 'user' && has(PERSON, side) ? PERSON[side] : null;
    if (!column) return null;
    const row = await prisma.user.findUnique({ where: { id: personId }, select: { [column]: true } });
    return row && { value: row[column], personId, area };
}

// Staff who decide on identity checks. Those who watch over the Susu circles
// see the same two papers beside a member (services/susu/adminSusuMonitor).
const REVIEW = ['users.kyc_approve', 'users.kyc_reject'];
const RIGHTS = { application: REVIEW, business: REVIEW, residency: [...REVIEW, 'susu.oversee'], user: [...REVIEW, 'susu.oversee'] };

/** 'OWNER', 'REVIEWER' or null. Read from the database at every opening. */
async function openerAs(prisma, viewer, paper) {
    const viewerId = viewer.id;
    if (paper.personId !== null && paper.personId === viewerId) return 'OWNER';
    if (adminDoorClosed(viewer)) return null;
    const role = await rbac.resolveEffectiveAdminRole(prisma, viewerId);
    return role && RIGHTS[paper.area].some((right) => rbac.checkAdminPermission({ id: viewerId, role }, right)) ? 'REVIEWER' : null;
}

// ── Opening ─────────────────────────────────────────────────────────────────

function addressOf(value, until) {
    const kept = readName(value);
    if (kept) {
        requireStore();
        // A raw file keeps its ending in its name.
        return { url: store.privateLink({ ...kept, format: kept.resourceType === 'raw' ? null : kept.format }, until), kind: kept.format === 'pdf' ? 'pdf' : 'image', old: false };
    }
    const kind = /\.pdf(?:[?#]|$)/i.test(value) ? 'pdf' : 'image';
    const ours = inOurStore(value);
    if (ours && store.canKeepPrivately()) return { url: store.privateLink({ ...ours, type: 'upload' }, until), kind, old: true };
    // Sent years ago as an address somewhere else. Only a web address opens.
    let url;
    try { url = new URL(value); } catch { throw notFound(); }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') throw notFound();
    return { url: url.href, kind, old: true, outside: !ours };
}

/**
 * Opens a paper for `viewer` ({ id, username }): { url, expiresAt, kind,
 * outside }. A paper that does not exist and one the viewer may not open get
 * the same answer. `outside` true: the file is on another website, so the
 * address does not end by itself.
 */
async function openPaper(prisma, viewer, of, { ip = null, until = FIVE_MINUTES() } = {}) {
    const paper = await findPaper(prisma, of);
    const as = paper && await openerAs(prisma, viewer, paper);
    if (!as || !paper.value) throw notFound();
    const { url, kind, old, outside: elsewhere = false } = addressOf(paper.value, until);
    try {
        await audit(prisma, {
            actorId: viewer.id, actorName: viewer.username, action: 'PAPER_OPENED', targetType: 'PAPER', targetId: of,
            metadata: { as, personId: paper.personId, old, outside: elsewhere }, ipAddress: ip,
        }, { throwOnError: true });
    } catch {
        throw new PaperError(503, 'PAPER_NOT_OPENED', 'This paper could not be opened. Try again.');
    }
    return { url, expiresAt: elsewhere ? null : until.toISOString(), kind, outside: elsewhere };
}

// ── The door address ────────────────────────────────────────────────────────
// The portals show a paper as a plain picture, and a browser sends no sign-in
// with that. So a list carries an address of ours that names the record and the
// one person it was made for, sealed, for five minutes. Opening it checks that
// person's rights again.

const doorKey = () => createHmac('sha256', process.env.JWT_SECRET || '').update('azaman private paper door').digest();
const seal = (text) => createHmac('sha256', doorKey()).update(text).digest('base64url');

function serverBase(req) {
    return (process.env.SERVER_BASE_URL || process.env.RENDER_EXTERNAL_URL || `${req.protocol}://${req.get('host')}`).replace(/\/+$/, '');
}

/** The address to show in place of a stored paper, or null when there is none. */
function doorTo(req, of, value) {
    if (!value || !process.env.JWT_SECRET) return null;
    const text = Buffer.from(JSON.stringify({ of, by: req.user.id, till: Date.now() + OPEN_FOR_MS })).toString('base64url');
    // The portals tell a PDF from a picture by the end of the address.
    const pdf = readName(value)?.format === 'pdf' || /\.pdf(?:[?#]|$)/i.test(value);
    return `${serverBase(req)}/api/papers/open/${pdf ? 'paper.pdf' : 'paper.jpg'}?t=${text}.${seal(text)}`;
}

/** { of, by, till } of a door address, or null when it is not ours or has ended. */
function readDoor(token) {
    const [text, mark, ...rest] = String(token || '').split('.');
    if (!text || !mark || rest.length || !process.env.JWT_SECRET) return null;
    const [given, right] = [Buffer.from(mark), Buffer.from(seal(text))];
    if (given.length !== right.length || !timingSafeEqual(given, right)) return null;
    const { of, by, till } = JSON.parse(Buffer.from(text, 'base64url').toString('utf8'));
    return Number.isInteger(by) && till > Date.now() ? { of, by, till } : null;
}

const dressApplication = (req, row) => ({
    ...row,
    ...Object.fromEntries(Object.entries(APPLICATION).map(([side, column]) => [column, doorTo(req, `application:${row.id}:${side}`, row[column])])),
});
const dressDocument = (req, row) => ({ ...row, documentUrl: doorTo(req, `business:${row.id}`, row.documentUrl) });
/** A person's row: only the paper columns it was read with are replaced. */
const dressPerson = (req, row) => ({
    ...row,
    ...('idImageFront' in row ? { idImageFront: doorTo(req, `user:${row.id}:front`, row.idImageFront) } : {}),
    ...('idImageBack' in row ? { idImageBack: doorTo(req, `user:${row.id}:back`, row.idImageBack) } : {}),
    ...('proofOfResidencyUrl' in row ? { proofOfResidencyUrl: doorTo(req, `residency:${row.id}`, row.proofOfResidencyUrl) } : {}),
});

/** Answers a refusal of this file. True when it did. */
function answerPaperError(res, err) {
    if (!(err instanceof PaperError)) return false;
    res.status(err.status).json({ success: false, code: err.code, message: err.message });
    return true;
}

module.exports = {
    OPEN_FOR_MS, PAPER_FOLDERS, PaperError, answerPaperError,
    keepPaper, acceptPaper, copyToPrivate, dropFirstCopy, readName, openPaper,
    readDoor, dressApplication, dressDocument, dressPerson,
};
