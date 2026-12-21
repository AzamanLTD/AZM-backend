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
    const db = {
        vehicleRepairEvent: { findFirst: jest.fn(async ({ where }) => {
            expect(where.action.in).toEqual(['QUOTE', 'COMPLETE']);
            return where.maintenance.businessProfileId === 'fleet' && where.maintenanceId === 'service' && where.revision === 2
                ? { revision: 2, receipt: saved } : null;
        }) },
        vehicleRepairReceipt: { create: jest.fn(async ({ data }) => {
            if (saved) throw Object.assign(new Error(), { code: 'P2002' });
            saved = data;
        }) },
    };
    app.use((req, res, next) => { req.user = { id: 52 }; req.adminBusinessScope = req.get('admin'); next(); });
    register(app, right => (req, res, next) => {
        expect(right).toBe('transit.maintenance.manage');
        if (req.get('limited')) return res.sendStatus(403);
        next();
    }, req => req.get('business') || 'fleet', () => db);
    return { api: request(app), db };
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
