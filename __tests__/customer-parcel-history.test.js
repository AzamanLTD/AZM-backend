'use strict';

jest.mock('../src/config/logger', () => ({ warn: jest.fn(), error: jest.fn() }));
const { myParcel, myParcels } = require('../services/businessOS/cargoService');

const createdAt = new Date('2026-01-01T10:00:00.000Z');
const rows = Array.from({ length: 51 }, (_, i) => ({
    id: '12345678-1234-1234-1234-' + String(100 - i).padStart(12, '0'),
    createdAt, receiverUserId: 'me', status: 'IN_TRANSIT', events: [],
    businessProfile: { id: 'store', businessName: 'Transit' },
}));
const member = { OR: [{ receiverUserId: 'me' }, { senderUserId: 'me' }] };

test.each([
    ['The receiver gave the code', 'CODE'],
    ['Handed over with a photo', 'PROOF_LINK'],
    ['Handed over without the code', 'WITHOUT_CODE'],
    ['Other staff details', null],
])('customer detail discloses just the handover method for %s', async (note, method) => {
    const event = { step: 'DELIVERED', status: 'DELIVERED', note, at: createdAt, actor: 'Staff' };
    const row = {
        ...rows[0], status: 'DELIVERED', deliveredAt: createdAt, events: [event],
        proofOfDeliveryUrl: 'https://files.example/private.jpg', handoverSealed: 'private',
    };
    const findFirst = jest.fn(async () => row);
    const db = { cargoParcel: { findFirst, findMany: async () => [row] } };
    const parcel = await myParcel(db, { userId: 'me', parcelId: row.id });
    expect(findFirst.mock.calls[0][0].where).toEqual({ id: row.id, ...member });
    expect(parcel.steps).toEqual([{
        step: 'DELIVERED', text: 'Handed over', at: createdAt,
        ...(method ? { handoverMethod: method } : {}),
    }]);
    expect(parcel.handoverCode).toBeNull();
    expect(JSON.stringify(parcel)).not.toMatch(/private|Staff|proofOfDeliveryUrl|handoverSealed/);
    const page = await myParcels(db, { userId: 'me' });
    expect(page.parcels[0].steps[0].handoverMethod).toBeUndefined();
    row.deliveredAt = new Date(+createdAt + 1000);
    expect((await myParcel(db, { userId: 'me', parcelId: row.id })).steps[0].handoverMethod).toBeUndefined();
});

test('a blocked waybill never exposes the collection code, attempt count or renewal events', async () => {
    const row = { ...rows[0], handoverSealed: 'private', handoverTries: 5, events: [{ step: 'NEW_CODE' }] };
    const db = { cargoParcel: { findFirst: async () => row } };
    const result = await myParcel(db, { userId: 'me', parcelId: row.id });
    expect(result).toMatchObject({ codeBlocked: true, handoverCode: null, steps: [] });
    expect(result.handoverTries).toBeUndefined();
    row.status = 'RETURNED';
    expect((await myParcel(db, { userId: 'me', parcelId: row.id })).codeBlocked).toBeUndefined();
});

test('older waybills keep the participant scope even at the same timestamp', async () => {
    const findMany = jest.fn().mockResolvedValueOnce(rows).mockResolvedValueOnce(rows.slice(50));
    const db = { cargoParcel: { findMany } };
    const first = await myParcels(db, { userId: 'me' });
    expect(first.parcels).toHaveLength(50);
    expect(first.nextCursor).toBe(createdAt.toISOString() + '~' + rows[49].id);
    expect(findMany.mock.calls[0][0]).toMatchObject({
        where: { AND: [member, {}] }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 51,
    });
    const next = await myParcels(db, { userId: 'me', cursor: first.nextCursor });
    expect(findMany.mock.calls[1][0].where).toEqual({ AND: [member, { OR: [
        { createdAt: { lt: createdAt } }, { createdAt, id: { lt: rows[49].id } },
    ] }] });
    expect(next.nextCursor).toBeNull();
    expect(next.parcels).toMatchObject([{ id: rows[50].id, you: 'RECEIVER', handoverCode: null }]);
});

test.each(['', 'junk', ['invalid'], '2026-02-30T10:00:00.000Z~' + rows[0].id])(
    'invalid history boundary %p cannot restart the list', async cursor => {
        const findMany = jest.fn();
        await expect(myParcels({ cargoParcel: { findMany } }, { userId: 'me', cursor }))
            .rejects.toMatchObject({ statusCode: 400, code: 'INVALID_PARCEL_CURSOR' });
        expect(findMany).not.toHaveBeenCalled();
    });
