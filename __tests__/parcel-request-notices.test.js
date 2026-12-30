'use strict';

jest.mock('../src/config/logger', () => ({ warn: jest.fn(), error: jest.fn() }));
const { cancel, myRequest } = require('../services/businessOS/parcelRequests');
const { tellParcels } = require('../services/businessOS/cargoService');

test.each(['CREATED', 'IN_TRANSIT', 'ARRIVED', 'DELIVERED', 'RETURNED', 'LOST', 'MOVED', 'NEW_CODE'])(
    '%s keeps shipment details out of customer notices', async kind => {
        const sendNotification = jest.fn().mockResolvedValue(true);
        const parcel = {
            id: 'parcel-id', senderUserId: 3, receiverUserId: 4,
            description: 'private contents', waybillNumber: 'private waybill', handoverCode: 'private code',
            transitTrip: { origin: 'private origin', destination: 'private destination', departureAt: new Date() },
        };
        await tellParcels({ sendNotification }, [parcel], kind);
        const sent = sendNotification.mock.calls.map(([notice]) => notice);
        expect(sent.map(n => n.userId).sort()).toEqual(kind === 'NEW_CODE' ? [4] : [3, 4]);
        for (const notice of sent) {
            expect(notice.actionPayload).toMatchObject({ action: 'OPEN_PARCEL', parcelId: parcel.id });
            expect(JSON.stringify(notice)).not.toContain('private');
        }
    },
);

function fixture() {
    const row = {
        id: 'request', transitTripId: 'trip',
        transitTrip: { businessProfileId: 'operator', departureAt: new Date(Date.now() + 60000),
            status: 'SCHEDULED', businessProfile: { category: 'LOGISTICS', isVerified: true }, vehicle: { isActive: true } },
    };
    const write = jest.fn().mockResolvedValue({ count: 1 });
    const tx = {
        $queryRawUnsafe: jest.fn().mockResolvedValue([{ id: row.transitTripId }]),
        parcelRequest: { findFirst: jest.fn().mockResolvedValue(row), updateMany: write },
    };
    const create = jest.fn().mockResolvedValue({ id: 'notice' });
    const db = {
        $transaction: async fn => fn(tx),
        businessProfile: { findUnique: async () => ({ userId: 3 }) },
        businessEmployee: { findMany: async () => [] },
        businessNotification: { create },
    };
    const sendNotification = jest.fn().mockRejectedValue(new Error('push unavailable'));
    const app = { get: key => ({ prisma: db, notificationService: { sendNotification } })[key] };
    return { db, app, write, create, sendNotification, tx };
}

test('a request notice needs both the authenticated user and a specific saved request', async () => {
    const findFirst = jest.fn().mockResolvedValue(null);
    const db = { parcelRequest: { findFirst } };
    const missing = { statusCode: 404, code: 'PARCEL_REQUEST_NOT_FOUND' };
    await expect(myRequest(db, undefined, 'request')).rejects.toMatchObject(missing);
    await expect(myRequest(db, 2, undefined)).rejects.toMatchObject(missing);
    expect(findFirst).not.toHaveBeenCalled();
    await expect(myRequest(db, 2, 'request')).rejects.toMatchObject(missing);
    expect(findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'request', userId: 2 } }));
});

test('a rolled back cancellation never announces a change', async () => {
    const f = fixture();
    f.db.$transaction = async fn => { await fn(f.tx); throw new Error('commit failed'); };
    await expect(cancel(f.db, 2, 'request', f.app)).rejects.toThrow('commit failed');
    expect(f.write).toHaveBeenCalledTimes(1);
    expect(f.create).not.toHaveBeenCalled();
    expect(f.sendNotification).not.toHaveBeenCalled();
});

test('failed push cannot undo or repeat a confirmed cancellation', async () => {
    const f = fixture();
    await expect(cancel(f.db, 2, 'request', f.app)).resolves.toMatchObject({ status: 'CANCELLED' });
    expect(f.tx.$queryRawUnsafe).toHaveBeenCalledWith(expect.stringContaining('FOR UPDATE'), 'trip');
    const [firstRead, secondRead] = f.tx.parcelRequest.findFirst.mock.invocationCallOrder;
    expect(firstRead).toBeLessThan(f.tx.$queryRawUnsafe.mock.invocationCallOrder[0]);
    expect(secondRead).toBeGreaterThan(f.tx.$queryRawUnsafe.mock.invocationCallOrder[0]);
    expect(secondRead).toBeLessThan(f.write.mock.invocationCallOrder[0]);
    expect(f.write).toHaveBeenCalledTimes(1);
    expect(f.create).toHaveBeenCalledTimes(1);
    expect(f.sendNotification).toHaveBeenCalledTimes(1);
});
