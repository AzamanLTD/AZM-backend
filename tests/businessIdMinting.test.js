// Business IDs (bizId), with the database stubbed.
//
// A bizId is "BIZ-" plus nine digits, drawn with crypto.randomInt so it
// cannot be guessed in sequence. The unique index on bizId is the final
// guard: when two registrations draw the same free id at once, the loser's
// create fails with P2002 and registration draws a new id instead of failing.
const crypto = require('crypto');
const businessService = require('../services/businessService');

const makePrisma = (createImpl) => ({
  $queryRaw: jest.fn().mockResolvedValue([]),
  businessProfile: {
    findFirst: jest.fn().mockResolvedValue(null),
    findUnique: jest.fn().mockResolvedValue(null),
    create: jest.fn(createImpl),
  },
});

const clash = () => Object.assign(new Error('Unique constraint failed'), {
  code: 'P2002', meta: { target: ['bizId'] },
});

afterEach(() => jest.restoreAllMocks());

test('a new business gets BIZ- and nine digits from the crypto generator', async () => {
  const spy = jest.spyOn(crypto, 'randomInt');
  const prisma = makePrisma(async ({ data }) => ({ id: 'b1', ...data }));
  const out = await businessService.registerBusiness(prisma, { userId: 7, businessName: 'Kofi Chop Bar', category: 'RESTAURANT' });
  expect(out.bizId).toMatch(/^BIZ-[1-9]\d{8}$/);
  expect(out.businessProfile.bizId).toBe(out.bizId);
  expect(spy).toHaveBeenCalledWith(100000000, 1000000000);
});

test('a bizId taken between the check and the insert is replaced, not reported as a failure', async () => {
  let calls = 0;
  const prisma = makePrisma(async ({ data }) => {
    calls += 1;
    if (calls === 1) throw clash();
    return { id: 'b1', ...data };
  });
  const out = await businessService.registerBusiness(prisma, { userId: 7, businessName: 'Kofi Chop Bar', category: 'RESTAURANT' });
  expect(prisma.businessProfile.create).toHaveBeenCalledTimes(2);
  expect(out.businessProfile.bizId).toBe(out.bizId);
  expect(out.bizId).toBe(prisma.businessProfile.create.mock.calls[1][0].data.bizId);
});

test('other unique failures are not retried', async () => {
  const other = Object.assign(new Error('Unique constraint failed'), { code: 'P2002', meta: { target: ['moolrePaymentId'] } });
  const prisma = makePrisma(async () => { throw other; });
  await expect(businessService.registerBusiness(prisma, { userId: 7, businessName: 'Kofi Chop Bar', category: 'RESTAURANT' })).rejects.toBe(other);
  expect(prisma.businessProfile.create).toHaveBeenCalledTimes(1);
});

test('repeated clashes stop after three inserts', async () => {
  const prisma = makePrisma(async () => { throw clash(); });
  await expect(businessService.registerBusiness(prisma, { userId: 7, businessName: 'Kofi Chop Bar', category: 'RESTAURANT' })).rejects.toMatchObject({ code: 'P2002' });
  expect(prisma.businessProfile.create).toHaveBeenCalledTimes(3);
});
