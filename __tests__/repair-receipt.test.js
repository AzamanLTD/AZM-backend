'use strict';
const express = require('express');
const request = require('supertest');
const sharp = require('sharp');
process.env.ENCRYPTION_KEY = require('node:crypto').randomBytes(32).toString('hex');
const register = require('../routes/repairReceiptRoutes');
const path = '/transit/fleet/maintenance/service/journal/2/receipt';

function fixture() {
    const app = express();
    let saved;
    const corrections = []; // rows as stored; user 1 owns the fleet, 52 works there
    const db = {
        vehicleRepairEvent: { findFirst: jest.fn(async ({ where }) => {
            expect(where.action.in).toEqual(['QUOTE', 'COMPLETE']);
            return where.maintenance.businessProfileId === 'fleet' && where.maintenanceId === 'service' && where.revision === 2
                ? {
                    maintenance: { businessProfile: { userId: 1 } },
                    receipt: saved ? { corrections: corrections.slice(-1).map(({ version }) => ({ version })) } : null,
                } : null;
        }) },
        vehicleRepairReceipt: { create: jest.fn(async ({ data }) => {
            if (saved) throw Object.assign(new Error(), { code: 'P2002' });
            saved = data;
        }), findUnique: jest.fn(async () => saved) },
        vehicleRepairReceiptCorrection: {
            create: jest.fn(async ({ data }) => {
                if (corrections.some(c => c.version === data.version)) throw Object.assign(new Error(), { code: 'P2002' });
                corrections.push(data);
            }),
            findUnique: jest.fn(async ({ where }) => corrections.find(
                c => c.version === where.maintenanceId_revision_version.version) ?? null),
        },
    };
    app.use((req, res, next) => { req.user = { id: Number(req.get('user') || 52), username: 'ama' }; req.adminBusinessScope = req.get('admin'); next(); });
    register(app, right => (req, res, next) => {
        expect(right).toBe('transit.maintenance.manage');
        if (req.get('limited')) return res.sendStatus(403);
        next();
    }, req => req.get('business') || 'fleet', () => db);
    return { api: request(app), db, corrections, original: () => saved };
}

const picture = async () => sharp({ create: { width: 48, height: 23, channels: 3, background: 'white' } })
    .withMetadata().jpeg().toBuffer();

test('stores one private image per event, strips metadata and scopes every read', async () => {
    const { api, db } = fixture();
    const bytes = await picture();
    await api.get(path).expect(404);
    const post = () => api.post(path).attach('receipt', bytes, 'image.jpg');
    const saved = await post().expect(200);
    expect(saved.body).toEqual({ success: true, revision: 2, hasReceipt: true });
    const row = db.vehicleRepairReceipt.create.mock.calls[0][0].data;
    expect(row).toMatchObject({ maintenanceId: 'service', revision: 2, uploadedBy: 52 });
    expect(row.sealedImage).not.toContain('image/jpeg');
    const res = await api.get(path).expect(200);
    expect(res.headers['cache-control']).toBe('private, no-store');
    expect(res.body.mime).toBe('image/jpeg');
    const metadata = await sharp(Buffer.from(res.body.image, 'base64')).metadata();
    expect(metadata.width).toBe(48);
    expect(metadata.exif).toBeUndefined();
    await post().expect(409);
    await api.get(path).set('business', 'other').expect(404);
    await api.get(path.replace('/2/', '/3/')).expect(404);
    expect(db.vehicleRepairReceipt.create).toHaveBeenCalledTimes(1);
});

test('no admin, no missing right, no invalid pictures or foreign records', async () => {
    const { api, db } = fixture();
    await api.get(path).set('admin','yes').expect(403);
    await api.post(path).set('limited','yes').expect(403);
    await api.post(path).attach('receipt', Buffer.from('wrong'),'image.jpg').expect(400);
    await api.post(path).attach('receipt', Buffer.alloc(3145729),'image.png').expect(413);
    await api.get(path.replace('/2/','/0/')).expect(400);
    expect(db.vehicleRepairEvent.findFirst).not.toHaveBeenCalled();
    await api.post(path).set('business','other').attach('receipt',await picture(),'image.jpg').expect(404);
    expect(db.vehicleRepairReceipt.create).not.toHaveBeenCalled();
});

test('exactly three MiB is within the upload limit',async()=>{
    const {api}=fixture();
    const bytes=Buffer.alloc(3*1024*1024);
    (await picture()).copy(bytes);
    await api.post(path).attach('receipt',bytes,'limit.jpg').expect(200);
});

test('a concurrent upload conflicts and storage failures stay private', async () => {
    const { api, db } = fixture();
    db.vehicleRepairReceipt.create.mockRejectedValueOnce({code:'P2002'}).mockRejectedValueOnce(new Error('private bytes'));
    const bytes = await picture();
    const post = () => api.post(path).attach('receipt',bytes,'image.jpg');
    await post().expect(409);
    const res = await post().expect(500);
    expect(res.text).not.toContain('private bytes');
});

describe('correcting a receipt attached to the wrong entry', () => {
    const colour = async background => sharp({ create: { width: 8, height: 8, channels: 3, background } }).png().toBuffer();
    async function attached() {
        const f = fixture();
        await f.api.post(path).attach('receipt', await colour('red'), 'a.png').expect(200);
        const right = await colour('blue');
        const correct = ({ user = '1', expectedVersion = '1', reason = ' Belongs to the other bus ' } = {}) => {
            const call = f.api.post(`${path}/correction`).set('user', user);
            if (expectedVersion !== null) call.field('expectedVersion', expectedVersion);
            if (reason !== null) call.field('reason', reason);
            return call.attach('receipt', right, 'b.png');
        };
        return { ...f, correct };
    }

    test('the owner adds the right picture with a reason, and the first one stays exactly as it was', async () => {
        const { api, db, corrections, original, correct } = await attached();
        const before = JSON.stringify(original());
        const first = await api.get(path).set('user', '1').expect(200);
        expect(first.body.version).toBe(1);
        const res = await correct().expect(200);
        expect(res.headers['cache-control']).toBe('private, no-store');
        expect(res.body).toEqual({ success: true, revision: 2, version: 2, hasReceipt: true });
        expect(corrections).toEqual([{
            maintenanceId: 'service', revision: 2, version: 2, reason: 'Belongs to the other bus',
            correctedBy: 1, actor: 'ama', sealedImage: expect.not.stringContaining('image/png'),
        }]);
        expect(JSON.stringify(original())).toBe(before);
        // The database object has no update or delete to call: a correction can only add.
        expect(Object.keys(db.vehicleRepairReceipt)).toEqual(['create', 'findUnique']);

        const now = await api.get(path).expect(200);
        expect(now.body.version).toBe(2);
        expect(now.body.image).not.toBe(first.body.image);
        const kept = await api.get(`${path}?version=1`).set('user', '1').expect(200);
        expect(kept.body).toEqual(first.body);
        await correct({ expectedVersion: '2' }).expect(200);
        expect(corrections.map(c => c.version)).toEqual([2, 3]);
    });

    test('only the owner corrects or opens a superseded picture', async () => {
        const { api, corrections, correct } = await attached();
        expect((await correct({ user: '52' }).expect(403)).body.code).toBe('OWNER_REQUIRED');
        expect(corrections).toEqual([]);
        await correct().expect(200);
        expect((await api.get(`${path}?version=1`).expect(403)).body.code).toBe('OWNER_REQUIRED');
        await api.get(`${path}?version=2`).expect(200);
        await api.post(`${path}/correction`).set('user', '1').set('admin', 'yes').expect(403);
        await api.post(`${path}/correction`).set('user', '1').set('limited', 'yes').expect(403);
        await correct({ expectedVersion: '2' }).set('business', 'other').expect(404);
    });

    test('a correction is bound to the version that was opened', async () => {
        const { db, corrections, correct } = await attached();
        expect((await correct({ expectedVersion: '2' }).expect(409)).body.code).toBe('RECEIPT_CHANGED');
        await correct().expect(200);
        // The same request again, as after a lost answer, adds nothing.
        expect((await correct().expect(409)).body.code).toBe('RECEIPT_CHANGED');
        expect(corrections).toHaveLength(1);
        // Two owners' devices at once: the database admits one.
        db.vehicleRepairReceiptCorrection.create.mockRejectedValueOnce({ code: 'P2002' });
        expect((await correct({ expectedVersion: '2' }).expect(409)).body.code).toBe('RECEIPT_CHANGED');
    });

    test.each([
        [{ reason: null }, 'INVALID_REASON'], [{ reason: '   ' }, 'INVALID_REASON'], [{ reason: 'x'.repeat(301) }, 'INVALID_REASON'],
        [{ expectedVersion: null }, 'INVALID_VERSION'], [{ expectedVersion: '0' }, 'INVALID_VERSION'], [{ expectedVersion: '1.5' }, 'INVALID_VERSION'],
    ])('refuses %j and stores nothing', async (input, code) => {
        const { corrections, correct } = await attached();
        expect((await correct(input).expect(400)).body.code).toBe(code);
        expect(corrections).toEqual([]);
    });

    test('300 characters outside ASCII fit, a missing receipt cannot be corrected, and faults stay private', async () => {
        const { api, db, corrections, correct } = await attached();
        await correct({ reason: 'ɛ'.repeat(300) }).expect(200);
        expect(corrections[0].reason).toHaveLength(300);
        await api.get(`${path}?version=3`).expect(404);
        await api.get(`${path}?version=x`).expect(400);
        db.vehicleRepairReceiptCorrection.create.mockRejectedValueOnce(new Error('private bytes'));
        expect((await correct({ expectedVersion: '2' }).expect(500)).text).not.toContain('private bytes');
        const empty = fixture();
        await empty.api.post(`${path}/correction`).set('user', '1').field('expectedVersion', '1').field('reason', 'Wrong bus')
            .attach('receipt', await colour('blue'), 'b.png').expect(404);
    });
});

describe('the prepared migrations on a real PostgreSQL engine (PGlite, in memory)', () => {
    let seen;
    beforeAll(() => {
        const out = require('node:child_process').execFileSync(process.execPath,
            [require('node:path').join(__dirname, '../test-support/repair-receipt-pglite-run.js')], { encoding: 'utf8', timeout: 60000 });
        seen = JSON.parse(out.split('\n').find(l => l.startsWith('RESULT ')).slice(7));
    }, 90000);

    test('stored entries and receipts are untouched by the migration and by corrections', () => {
        expect(seen.afterMigration).toEqual(seen.before);
        expect(seen.afterCorrections).toEqual(seen.before);
        expect(seen.versions).toEqual([2, 3]);
    });
    test('the database refuses a repeated version, version 1, a blank reason and a correction of nothing', () => {
        expect(seen.refused).toEqual({ repeated: '23505', first: '23514', blank: '23514', orphan: '23503' });
    });
    test('the columns are the ones the Prisma model has', () => {
        const { SCHEMA } = require('../test-support/storeRewardsPrismaStub');
        expect(seen.columns).toEqual(Object.entries(SCHEMA.VehicleRepairReceiptCorrection.fields).filter(([, f]) => !f.relation).map(([n]) => n));
    });
});
