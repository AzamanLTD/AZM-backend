'use strict';

const { randomUUID } = require('node:crypto');
const cipher = require('./crypto/fieldCipher');
const domain = require('./externalPaymentRecord');
const { normalizeAmount } = require('./paymentRequestService');
const userBlocks = require('./userBlockService');

class RecordError extends Error {
    constructor(status, code, message) {
        super(message);
        this.status = status;
        this.code = code;
    }
}

function reject(status, code, message) {
    throw new RecordError(status, code, message);
}

function missing() {
    reject(404, 'NOT_FOUND', 'This payment record is unavailable.');
}

function stale() {
    reject(409, 'STALE_RECORD', 'This record changed. Refresh before continuing.');
}

function seal(value) {
    const encrypted = cipher.encrypt(JSON.stringify(value));
    if (!cipher.isEncrypted(encrypted)) throw new Error('Encryption unavailable');
    return encrypted;
}

function read(value) {
    if (!cipher.isEncrypted(value)) throw new Error('Invalid storage envelope');
    return JSON.parse(cipher.decrypt(value));
}

function checked(fn) {
    try {
        return fn();
    } catch {
        reject(400, 'INVALID_RECORD', 'Check the amount, payment details and reason.');
    }
}

async function methodFor(db, user) {
    const [row] = await db.$queryRaw`SELECT revision, details FROM "ExternalReceivingMethod"
        WHERE "ownerId" = ${user}::int FOR SHARE`;
    return row ? { revision: row.revision, method: read(row.details) } : null;
}

async function removeMethod(db, user) {
    return db.$executeRaw`DELETE FROM "ExternalReceivingMethod" WHERE "ownerId"=${user}::int`;
}

async function saveMethod(db, user, method) {
    const [row] = await db.$queryRaw`INSERT INTO "ExternalReceivingMethod" ("ownerId", revision, details)
        VALUES (${user}::int, ${randomUUID()}, ${seal(method)})
        ON CONFLICT ("ownerId") DO UPDATE SET revision=EXCLUDED.revision,
            details=EXCLUDED.details, "updatedAt"=CURRENT_TIMESTAMP RETURNING details`;
    return read(row.details);
}

// Only callers on the accepted friendship may open details. Re-check on
// every read including the private receipt. Projection does not expose IDs
// of stored assets or account details from an old method revision.
async function load(db, user, id) {
    const [row] = await db.$queryRaw`SELECT p.*, u.username FROM "ExternalPayment" p
        JOIN "Friendship" f ON f.id=p."friendshipId"
        JOIN "User" u ON u.id=CASE WHEN f."requesterId"=${user}::int THEN f."addresseeId" ELSE f."requesterId" END
        WHERE p.payload IS NOT NULL AND p.id=${id} AND f.status='ACCEPTED'
        AND ${user}::int IN (f."requesterId",f."addresseeId") FOR SHARE OF f`;
    if (!row) missing();
    return row;
}

function project(row, user) {
    const data = read(row.payload);
    if (data.id !== row.id || data.version !== row.version ||
        ![data.payer, data.recipient].includes(String(user))) missing();
    const { payer, recipient, destinationVersion, createdBy, reviewedBy, proof, ...publicFields } = data;
    const result = {
        ...publicFields, friendshipId: row.friendshipId, otherName: row.username,
        role: String(user) === payer ? 'PAYER' : 'RECIPIENT',
        createdAt: row.createdAt, updatedAt: row.updatedAt,
    };
    if (proof) {
        result.proof = { amount: proof.amount, paidAt: proof.paidAt, reference: proof.reference, sender: proof.sender };
    }
    return result;
}

async function detail(db, user, id) {
    const row = await load(db, user, id);
    const result = project(row, user);
    const data = read(row.payload);
    if (data.status === 'AWAITING_PROOF') {
        const current = await methodFor(db, Number(data.recipient));
        result.destination = current?.revision === data.destinationVersion ? current.method : null;
    }
    return result;
}

async function list(db, user, friendshipId, cursor) {
    // The personal ledger also includes a minimal, read-only entry after a
    // friendship ends. A chat filter must never reopen the former conversation.
    const rows = await db.$queryRaw`SELECT p.*, u.username, f.id IS NULL AS archived FROM "ExternalPayment" p
        LEFT JOIN "Friendship" f ON f.id=p."friendshipId" AND f.status='ACCEPTED'
          AND f."requesterId"=p."requesterId" AND f."addresseeId"=p."addresseeId"
        LEFT JOIN "User" u ON u.id=CASE WHEN f."requesterId"=${user}::int THEN f."addresseeId" ELSE f."requesterId" END
        WHERE p.payload IS NOT NULL AND ${user}::int IN (p."requesterId", p."addresseeId")
        AND (${friendshipId}::text IS NULL OR f.id=${friendshipId}::text)
        AND p.sequence < ${cursor || '9223372036854775807'}::bigint
        ORDER BY p.sequence DESC LIMIT 31`;
    return {
        records: rows.slice(0, 30).map(row => {
            const record = project(row, user);
            if (!row.archived) return record;
            const { id, version, role, kind, amount, status, createdAt, updatedAt } = record;
            return { id, version, role, kind, amount, status, createdAt, updatedAt,
                archived: true, description: 'Archived payment' };
        }),
        nextCursor: rows.length > 30 ? String(rows[29].sequence) : null,
    };
}

async function event(tx, record, user, receipt = null) {
    // Preserve the amounts independently of the personal text and receipt
    // so account erasure can discard both without destroying the figures.
    const figures = seal({ amount: record.amount, reported: record.proof?.amount,
        received: record.received ?? record.dispute?.received, paidAt: record.proof?.paidAt });
    await tx.$executeRaw`INSERT INTO "ExternalPaymentEvent"
        ("recordId",version,"actorId",status,receipt,figures,"friendshipId")
        SELECT id,${record.version}::int,${user}::int,${record.status},${receipt},${figures},"friendshipId"
        FROM "ExternalPayment" WHERE id=${record.id}`;
}

// Serialize per actor so concurrent uploads cannot all claim the last slot.
async function checkQuota(tx, user, version, limit) {
    await tx.$queryRaw`SELECT id FROM "User" WHERE id=${user}::int FOR NO KEY UPDATE`;
    const [row] = await tx.$queryRaw`SELECT COUNT(*)::int AS total FROM "ExternalPaymentEvent"
        WHERE "actorId"=${user}::int AND version=${version}::int
        AND "createdAt" >= CURRENT_TIMESTAMP - INTERVAL '24 hours'`;
    if (row.total >= limit) reject(429, 'DAILY_LIMIT', 'Daily payment record limit reached. Try again later.');
}

async function create(db, user, input) {
    return db.$transaction(async tx => {
        const [friend] = await tx.$queryRaw`SELECT "requesterId", "addresseeId" FROM "Friendship"
            WHERE id=${input.friendshipId} AND status='ACCEPTED'
            AND ${user}::int IN ("requesterId","addresseeId") FOR SHARE`;
        if (!friend) missing();
        const other = user === friend.requesterId ? friend.addresseeId : friend.requesterId;
        const payer = String(input.kind === 'SEND' ? user : other);
        const recipient = String(input.kind === 'SEND' ? other : user);
        const amount = checked(() => normalizeAmount(input.amount));
        const existing = async () => {
            const [row] = await tx.$queryRaw`SELECT id,payload,"friendshipId" FROM "ExternalPayment"
                WHERE "creatorId"=${user}::int AND "requestId"=${input.clientRequestId}`;
            if (!row) return null;
            if (!row.payload) missing();
            const old = read(row.payload);
            if (row.friendshipId !== input.friendshipId || old.amount !== amount ||
                old.description !== input.description || old.kind !== input.kind) {
                reject(409, 'REQUEST_CONFLICT', 'This request was already used for different details.');
            }
            return detail(tx, user, row.id);
        };
        const replay = await existing();
        if (replay) return { record: replay };
        // Only a new record is refused: one already made can still be settled.
        if (await userBlocks.isBlockedBetween(tx, user, other)) {
            const { status, code, message } = userBlocks.REFUSAL;
            reject(status, code, message);
        }
        const method = await methodFor(tx, Number(recipient));
        if (!method) reject(409, 'METHOD_REQUIRED', input.kind === 'SEND'
            ? 'Ask the recipient to add receiving details.' : 'Add your receiving details before requesting payment.');
        await checkQuota(tx, user, 1, 60);
        const id = randomUUID();
        const data = checked(() => domain.begin({
            id, payer, recipient, amount, description: input.description,
            destination: { owner: recipient, active: true, versionId: method.revision },
        }, String(user)));
        const count = await tx.$executeRaw`INSERT INTO "ExternalPayment"
            (id,"friendshipId","creatorId","requestId",version,payload)
            VALUES (${id},${input.friendshipId},${user}::int,${input.clientRequestId},1,${seal(data)})
            ON CONFLICT ("creatorId","requestId") DO NOTHING`;
        if (!count) return { record: (await existing()) || stale() };
        await event(tx, data, user);
        return { record: await detail(tx, user, id), notify: other };
    });
}

async function change(db, user, id, input, file) {
    return db.$transaction(async tx => {
        const row = await load(tx, user, id);
        const current = read(row.payload);
        const actor = String(user);
        if (current.id !== id || (file ? current.payer : current.recipient) !== actor) missing();
        if (input.version !== row.version || row.version !== (file ? 1 : 2)) stale();
        if (file) await checkQuota(tx, user, 2, 20);
        const receipt = file ? {
            id: randomUUID(), owner: actor, recordId: id, ready: true,
            mime: file.mimetype, image: file.buffer.toString('base64'),
        } : null;
        const next = checked(() => file
            ? domain.report(current, actor, input.version, input, receipt)
            : domain.review(current, actor, input.version, input));
        const count = await tx.$executeRaw`UPDATE "ExternalPayment"
            SET version=${next.version}::int,payload=${seal(next)},"updatedAt"=CURRENT_TIMESTAMP
            WHERE id=${id} AND version=${row.version}::int`;
        if (count !== 1) stale();
        await event(tx, next, user, receipt ? seal(receipt) : null);
        return { record: await detail(tx, user, id), notify: Number(file ? current.recipient : current.payer) };
    });
}

async function receipt(db, user, id) {
    return db.$transaction(async tx => {
        const row = await load(tx, user, id);
        project(row, user);
        const [entry] = await tx.$queryRaw`SELECT receipt FROM "ExternalPaymentEvent"
            WHERE "recordId"=${id} AND version=2`;
        if (!entry?.receipt) missing();
        const file = read(entry.receipt);
        if (file.recordId !== id || file.id !== read(row.payload).proof?.assetId) missing();
        return { mime: file.mime, bytes: Buffer.from(file.image, 'base64') };
    });
}

module.exports = { seal, read, checked, reject, RecordError, methodFor, saveMethod, removeMethod, create, list, detail, change, receipt };
