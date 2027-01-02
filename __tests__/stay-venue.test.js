'use strict';

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { businessUpdateSchema } = require('../services/validation/businessSchemas');
const { toPublicBusinessProfile, toPublicBusinessCard } = require('../services/marketplace/publicBusinessProfile');
const service = require('../services/businessService');
const controller = require('../controllers/businessController');
const actors = require('../services/businessActor');
const render = require('../services/storefrontRenderService');

const venue = { enabled: true, types: ['POOL_PARTY', 'GATHERING'], capacity: 120 };
function db(overrides = {}) {
    let row = { id: 'hotel-2', userId: 9, category: 'HOSPITALITY', businessMeta: { unrelated: 7 }, ...overrides };
    const tx = {
        $queryRaw: jest.fn(async () => [{ id: row.id }]),
        businessProfile: {
            findUnique: jest.fn(async () => row),
            update: jest.fn(async ({ data }) => { row = { ...row, ...data }; return row; }),
        },
    };
    return { ...tx, $transaction: jest.fn((fn) => fn(tx)) };
}
const patch = (prisma, updates) => service.updateBusinessProfile(prisma, { userId: 9, businessProfileId: 'hotel-2', updates });
afterEach(() => jest.restoreAllMocks());

test('the owner updates the selected hotel and invalidates its cached profile', async () => {
    const prisma = db();
    const actor = jest.spyOn(actors, 'resolveBusinessActor').mockResolvedValue({
        businessProfileId: 'hotel-2', ownerUserId: 9, isOwner: true,
    });
    const invalidate = jest.spyOn(render, 'invalidateCache').mockResolvedValue();
    const req = { app: { get: () => prisma }, body: { stayVenue: venue }, user: { id: 9 } };
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    await controller.updateBusinessProfile(req, res);
    expect(res.status).toHaveBeenCalledWith(200);
    expect(prisma.businessProfile.update).toHaveBeenCalledWith({
        where: { id: 'hotel-2' }, data: { businessMeta: { unrelated: 7, stayVenue: venue } },
    });
    expect(invalidate).toHaveBeenCalledWith('hotel-2');
    actor.mockResolvedValue({ businessProfileId: 'hotel-2', ownerUserId: 9, isOwner: false });
    await controller.updateBusinessProfile({ ...req, user: { id: 10 } }, res);
    expect(res.status).toHaveBeenLastCalledWith(403);
    expect(prisma.businessProfile.update).toHaveBeenCalledTimes(1);
    expect(invalidate).toHaveBeenCalledTimes(1);
});

test('metadata siblings survive either patch order and disabling removes public venue hire', async () => {
    for (const updates of [
        { stayVenue: venue, offerEscrowProtection: false },
        { offerEscrowProtection: false, stayVenue: venue },
    ]) {
        const prisma = db();
        const result = await patch(prisma, updates);
        expect(result.businessMeta).toEqual({ unrelated: 7, escrowProtection: { enabled: false }, stayVenue: venue });
        expect(toPublicBusinessProfile(result).businessMeta).toEqual({ stayVenue: venue });
        const disabled = await patch(prisma, { stayVenue: { enabled: false } });
        expect(toPublicBusinessProfile(disabled).businessMeta).toBeNull();
    }
});

test.each([null, false, {}, { enabled: 'true' }, { enabled: true, types: [] },
    { ...venue, types: ['POOL_PARTY', 'POOL_PARTY'] }, { ...venue, types: ['ROOM'] },
    { ...venue, capacity: 0 }, { ...venue, capacity: 1000001 }, { ...venue, capacity: 1.5 },
    { ...venue, capacity: '3' }, { ...venue, private: true }])('rejects invalid venue data %j', async (stayVenue) => {
    const prisma = db();
    expect(businessUpdateSchema.safeParse({ stayVenue }).success).toBe(false);
    await expect(patch(prisma, { stayVenue })).rejects.toMatchObject({ statusCode: 400 });
    expect(prisma.businessProfile.update).not.toHaveBeenCalled();
});

test('no hire from another owner, another vertical or a simultaneous category change', async () => {
    for (const values of [{ userId: 7 }, { category: 'RETAIL' }]) {
        await expect(patch(db(values), { stayVenue: venue })).rejects.toMatchObject({ statusCode: 400 });
    }
    await expect(patch(db(), { stayVenue: venue, category: 'RETAIL' })).rejects.toMatchObject({ statusCode: 400 });
});

test('public search and detail expose only the declared types with known capacity', () => {
    const publicFields = { enabled: true, types: ['WEDDING', 'MEETING', 'CONFERENCE', 'PARTY', 'FUNERAL', 'OTHER'] };
    expect(businessUpdateSchema.safeParse({ stayVenue: publicFields }).success).toBe(true);
    for (const project of [toPublicBusinessProfile, toPublicBusinessCard]) {
        const businessMeta = { stayVenue: { ...publicFields, capacity: null, private: 'hidden' } };
        expect(project({ category: 'HOSPITALITY', businessMeta }).businessMeta).toEqual({ stayVenue: publicFields });
        expect(project({ category: 'RETAIL', businessMeta }).businessMeta).toBeNull();
        expect(project({ category: 'HOSPITALITY', businessMeta: { stayVenue: { ...venue, capacity: -2 } } }).businessMeta).toBeNull();
    }
});
