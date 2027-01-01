// services/devicePairingService.js
// =============================================================================
// A staff phone as the portal's companion (plan A3, first slice).
//
//   1. The portal (devices.manage) starts a pairing: a random token shown as a
//      QR for two minutes. Only its SHA-256 is stored.
//   2. A staff member of the same business (owner or ACTIVE employee) scans it
//      in the app. The phone is paired to that portal session for the shift
//      (default 8 hours, at most 12), and the portal hears device_paired.
//   3. While paired, what the phone scans (a barcode, a customer's QR code) is
//      relayed to the portal user who paired it (device_scan). The scan is not
//      stored; only when and how many. The portal page that receives it decides
//      what it means, under the portal user's own rights.
//   4. The portal can end any of its business's pairings; the phone can end its
//      own. A pairing past endsAt is treated as ended.
//
// The phone's own powers do not grow: a scan only types into a page someone
// with the right is already looking at. The pairing answer carries the staff
// member's permissions so the app shows only what they may do.
// =============================================================================
'use strict';

const crypto = require('crypto');

const PENDING_MS = 2 * 60 * 1000;
const DEFAULT_SHIFT_HOURS = 8;
const MAX_SHIFT_HOURS = 12;
const MAX_ACTIVE_PER_BUSINESS = 20;
const MAX_SCAN_LENGTH = 512;
const SCAN_KINDS = new Set(['BARCODE', 'QR']);
const EVENTS = Object.freeze({
    DEVICE_PAIRED: 'device_paired',
    DEVICE_ENDED: 'device_ended',
    DEVICE_SCAN: 'device_scan',
});
const QR_PREFIX = 'azaman://pair/';

const fail = (code, message, statusCode = 400) => Object.assign(new Error(message), { code, statusCode });
const hash = (token) => crypto.createHash('sha256').update(String(token)).digest('hex');
const clean = (v, max) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max) : '');

/** The token from what the phone scanned: the bare token or the QR's link. */
function tokenFrom(scanned) {
    if (typeof scanned !== 'string') return null;
    const raw = scanned.trim();
    const t = raw.startsWith(QR_PREFIX) ? raw.slice(QR_PREFIX.length) : raw;
    return /^[A-Za-z0-9_-]{32,64}$/.test(t) ? t : null;
}

const isLive = (p, now) => p.status === 'PAIRED' && (!p.endsAt || p.endsAt > now);

function view(p, { staffName = null, now = new Date() } = {}) {
    return {
        id: p.id,
        label: p.label,
        status: p.status === 'PAIRED' && !isLive(p, now) ? 'ENDED' : p.status,
        deviceName: p.deviceName || null,
        staffUserId: p.staffUserId ?? null,
        staffName,
        pairedAt: p.pairedAt || null,
        endsAt: p.endsAt || null,
        endedAt: p.endedAt || null,
        lastScanAt: p.lastScanAt || null,
        scanCount: p.scanCount || 0,
        expiresAt: p.status === 'PENDING' ? p.expiresAt : null,
    };
}

function emitTo(io, userId, event, payload) {
    if (!io || userId == null) return;
    try {
        io.to(`user_${userId}`).emit(event, payload);
    } catch (_) { /* live is best effort */ }
}

async function namesOf(prisma, ids) {
    const list = [...new Set(ids.filter((v) => v != null))];
    if (!list.length) return new Map();
    const users = await prisma.user.findMany({ where: { id: { in: list } }, select: { id: true, username: true } });
    return new Map(users.map((u) => [u.id, u.username]));
}

/** Portal: start a pairing. Returns the QR text once; it is never readable again. */
async function start(prisma, { businessProfileId, userId, label, now = new Date() }) {
    const name = clean(label, 60) || 'Portal';
    const active = await prisma.devicePairing.count({
        where: { businessProfileId, status: 'PAIRED', OR: [{ endsAt: null }, { endsAt: { gt: now } }] },
    });
    if (active >= MAX_ACTIVE_PER_BUSINESS) {
        throw fail('TOO_MANY_DEVICES', `This business already has ${MAX_ACTIVE_PER_BUSINESS} paired phones. End one first.`, 409);
    }
    const token = crypto.randomBytes(32).toString('base64url');
    const pairing = await prisma.devicePairing.create({
        data: {
            businessProfileId,
            createdById: userId,
            label: name,
            tokenHash: hash(token),
            status: 'PENDING',
            expiresAt: new Date(now.getTime() + PENDING_MS),
        },
    });
    return { pairing: view(pairing, { now }), qr: `${QR_PREFIX}${token}` };
}

/** Phone: claim a pairing by its scanned QR. */
async function claim(prisma, { userId, scanned, deviceName, shiftHours, io, now = new Date() }) {
    const token = tokenFrom(scanned);
    if (!token) throw fail('NOT_A_PAIRING_CODE', 'That is not a portal pairing code.', 400);
    const pairing = await prisma.devicePairing.findUnique({ where: { tokenHash: hash(token) } });
    if (!pairing || pairing.status !== 'PENDING') {
        throw fail('PAIRING_NOT_FOUND', 'This code has already been used or was replaced. Show a new code on the portal.', 404);
    }
    if (pairing.expiresAt <= now) throw fail('PAIRING_EXPIRED', 'This code has expired. Show a new code on the portal.', 410);

    const { resolveBusinessContext, resolvePermissions } = require('../middleware/requirePermission');
    const context = await resolveBusinessContext(prisma, { id: userId });
    if (!context || context.businessProfileId !== pairing.businessProfileId) {
        throw fail('NOT_STAFF_HERE', 'Only staff of this business can pair a phone to its portal.', 403);
    }
    const hours = Number.isFinite(Number(shiftHours)) && Number(shiftHours) > 0
        ? Math.min(Number(shiftHours), MAX_SHIFT_HOURS)
        : DEFAULT_SHIFT_HOURS;
    // One live pairing per phone user: a new one ends the old.
    await prisma.devicePairing.updateMany({
        where: { staffUserId: userId, status: 'PAIRED' },
        data: { status: 'ENDED', endedAt: now, endedById: userId },
    });
    const won = await prisma.devicePairing.updateMany({
        where: { id: pairing.id, status: 'PENDING' },
        data: {
            status: 'PAIRED',
            staffUserId: userId,
            deviceName: clean(deviceName, 60) || null,
            pairedAt: now,
            endsAt: new Date(now.getTime() + hours * 3600 * 1000),
        },
    });
    if (won.count !== 1) throw fail('PAIRING_NOT_FOUND', 'This code has already been used. Show a new code on the portal.', 404);
    const paired = await prisma.devicePairing.findUnique({ where: { id: pairing.id } });
    const permissions = await resolvePermissions(prisma, userId, pairing.businessProfileId);
    const names = await namesOf(prisma, [userId]);
    const out = view(paired, { staffName: names.get(userId) || null, now });
    emitTo(io, pairing.createdById, EVENTS.DEVICE_PAIRED, { pairing: out });
    const business = await prisma.businessProfile.findUnique({
        where: { id: pairing.businessProfileId },
        select: { id: true, businessName: true },
    });
    return { pairing: out, permissions, business: business ? { id: business.id, name: business.businessName } : null };
}

/** Portal: the business's pairings that are waiting or live. */
async function listForBusiness(prisma, { businessProfileId, now = new Date() }) {
    const rows = await prisma.devicePairing.findMany({
        where: {
            businessProfileId,
            OR: [
                { status: 'PAIRED', OR: [{ endsAt: null }, { endsAt: { gt: now } }] },
                { status: 'PENDING', expiresAt: { gt: now } },
            ],
        },
        orderBy: { createdAt: 'desc' },
        take: 50,
    });
    const names = await namesOf(prisma, rows.map((r) => r.staffUserId));
    return rows.map((r) => view(r, { staffName: names.get(r.staffUserId) || null, now }));
}

/** Phone: my live pairing, if any. */
async function mine(prisma, { userId, now = new Date() }) {
    const p = await prisma.devicePairing.findFirst({
        where: { staffUserId: userId, status: 'PAIRED', OR: [{ endsAt: null }, { endsAt: { gt: now } }] },
        orderBy: { pairedAt: 'desc' },
    });
    if (!p) return null;
    const business = await prisma.businessProfile.findUnique({
        where: { id: p.businessProfileId },
        select: { id: true, businessName: true },
    });
    return { ...view(p, { now }), business: business ? { id: business.id, name: business.businessName } : null };
}

async function endOne(prisma, p, { byUserId, io, now }) {
    if (p.status === 'ENDED') return view(p, { now });
    const ended = await prisma.devicePairing.update({
        where: { id: p.id },
        data: { status: 'ENDED', endedAt: now, endedById: byUserId },
    });
    const out = view(ended, { now });
    emitTo(io, p.createdById, EVENTS.DEVICE_ENDED, { pairing: out });
    if (p.staffUserId != null) emitTo(io, p.staffUserId, EVENTS.DEVICE_ENDED, { pairing: out });
    return out;
}

/** Portal: end one of this business's pairings (waiting or live). */
async function endByBusiness(prisma, { businessProfileId, id, userId, io, now = new Date() }) {
    const p = typeof id === 'string' ? await prisma.devicePairing.findUnique({ where: { id } }) : null;
    if (!p || p.businessProfileId !== businessProfileId) throw fail('PAIRING_NOT_FOUND', 'That phone is not paired here.', 404);
    return endOne(prisma, p, { byUserId: userId, io, now });
}

/** Phone: end my own pairing. */
async function endMine(prisma, { userId, id, io, now = new Date() }) {
    const p = typeof id === 'string' ? await prisma.devicePairing.findUnique({ where: { id } }) : null;
    if (!p || p.staffUserId !== userId) throw fail('PAIRING_NOT_FOUND', 'This phone is not paired.', 404);
    return endOne(prisma, p, { byUserId: userId, io, now });
}

/**
 * Ends every pairing that rests on one person's job here: the phone they
 * paired, and, when `started` is true, the codes and phones they paired as
 * the person at the portal. Call inside the change that ends their access and
 * hand the rows to tellEnded after the commit.
 */
async function endForPerson(db, { businessProfileId, userId, started = false, byUserId, now = new Date() }) {
    const rows = await db.devicePairing.findMany({
        where: {
            businessProfileId,
            status: { in: ['PAIRED', 'PENDING'] },
            OR: [{ staffUserId: userId }, ...(started ? [{ createdById: userId }] : [])],
        },
    });
    if (!rows.length) return [];
    const ended = { status: 'ENDED', endedAt: now, endedById: byUserId };
    await db.devicePairing.updateMany({ where: { id: { in: rows.map((p) => p.id) }, status: { not: 'ENDED' } }, data: ended });
    // One past its end time, or a code nobody scanned in time, was over already.
    return rows
        .filter((p) => (p.status === 'PENDING' ? p.expiresAt > now : isLive(p, now)))
        .map((p) => ({ ...p, ...ended }));
}

/** The live signal for pairings ended by endForPerson. */
function tellEnded(io, rows) {
    for (const p of rows) {
        const pairing = view(p);
        for (const userId of new Set([p.createdById, p.staffUserId])) emitTo(io, userId, EVENTS.DEVICE_ENDED, { pairing });
    }
}

/** How many phones and waiting codes endForPerson would end. */
const countForPerson = (db, { businessProfileId, userId, now = new Date() }) => db.devicePairing.count({
    where: {
        businessProfileId,
        AND: [
            { OR: [{ staffUserId: userId }, { createdById: userId }] },
            { status: 'PAIRED', OR: [{ endsAt: null }, { endsAt: { gt: now } }] },
        ],
    },
});

// A user may also have other tabs or a phone in the room. Socket.IO supplies
// partial replies at timeout. One matching portal receipt is sufficient.
const RECEIPT_MS = 2000;
function portalReceived(io, userId, scan) {
    if (!io || userId == null) return false;
    return new Promise((resolve) => {
        const guard = setTimeout(() => resolve(false), RECEIPT_MS + 250);
        const finish = (_, replies) => {
            clearTimeout(guard);
            resolve(Array.isArray(replies) && replies.some((reply) =>
                reply?.received === true && reply.pairingId === scan.pairingId));
        };
        try {
            io.to(`user_${userId}`).timeout(RECEIPT_MS).emit(EVENTS.DEVICE_SCAN, scan, finish);
        } catch {
            finish(null, []);
        }
    });
}

/** Phone: send what it scanned into the paired portal page. */
async function relayScan(prisma, { userId, id, kind, value, io, requireReceipt = false, now }) {
    const k = typeof kind === 'string' ? kind.toUpperCase() : '';
    if (!SCAN_KINDS.has(k)) throw fail('INVALID_SCAN', 'A scan is a barcode or a QR code.', 400);
    const text = typeof value === 'string' ? value.trim() : '';
    if (!text || text.length > MAX_SCAN_LENGTH || /[\u0000-\u0008\u000b-\u001f\u007f]/.test(text)) {
        throw fail('INVALID_SCAN', 'That scan could not be read. Try again.', 400);
    }
    const p = typeof id === 'string' ? await prisma.devicePairing.findUnique({ where: { id } }) : null;
    if (!p || p.staffUserId !== userId) throw fail('PAIRING_NOT_FOUND', 'This phone is not paired.', 404);
    const ended = () => fail('PAIRING_ENDED', 'This phone is no longer paired. Pair it again from the portal.', 409);
    if (!isLive(p, now ?? new Date())) throw ended();
    const names = await namesOf(prisma, [userId]);
    // Claim this scan against the still-active shift immediately before emit.
    // The counter records scans, including those with an uncertain receipt.
    const at = now ?? new Date();
    const recorded = await prisma.devicePairing.updateMany({
        where: {
            id: p.id, staffUserId: userId, businessProfileId: p.businessProfileId,
            createdById: p.createdById, status: 'PAIRED',
            OR: [{ endsAt: null }, { endsAt: { gt: at } }],
        },
        data: { lastScanAt: at, scanCount: { increment: 1 } },
    });
    if (recorded.count !== 1) throw ended();
    const scan = {
        pairingId: p.id,
        businessProfileId: p.businessProfileId,
        label: p.label,
        kind: k,
        value: text,
        staffUserId: userId,
        staffName: names.get(userId) || null,
        at: at.toISOString(),
    };
    if (requireReceipt === true) {
        if (!await portalReceived(io, p.createdById, scan)) {
            throw fail('SCAN_UNCONFIRMED', 'Receipt was not confirmed. Check the portal before scanning again.', 409);
        }
        return { delivered: true, receivedByPortal: true, at: scan.at };
    }
    emitTo(io, p.createdById, EVENTS.DEVICE_SCAN, scan);
    return { delivered: true, at: scan.at };
}

module.exports = {
    start,
    claim,
    listForBusiness,
    mine,
    endByBusiness,
    endMine,
    endForPerson,
    tellEnded,
    countForPerson,
    relayScan,
    tokenFrom,
    hash,
    EVENTS,
    QR_PREFIX,
    PENDING_MS,
    DEFAULT_SHIFT_HOURS,
    MAX_SHIFT_HOURS,
    MAX_SCAN_LENGTH,
};
