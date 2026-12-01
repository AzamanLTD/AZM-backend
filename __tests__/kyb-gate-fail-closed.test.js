const { kybGate } = require('../middleware/kybGateMiddleware');

describe('kybGate security boundary', () => {
    const makeResponse = () => ({
        status: jest.fn().mockReturnThis(),
        json: jest.fn().mockReturnThis(),
    });

    test('fails closed with 503 when the Prisma client is unavailable', async () => {
        const req = { user: { id: 7 }, app: { get: jest.fn().mockReturnValue(undefined) } };
        const res = makeResponse();
        const next = jest.fn();

        await kybGate(req, res, next);

        expect(res.status).toHaveBeenCalledWith(503);
        expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'KYB_GATE_UNAVAILABLE' }));
        expect(next).not.toHaveBeenCalled();
    });

    test('fails closed with 503 when the business verification lookup errors', async () => {
        const req = {
            user: { id: 7 },
            app: {
                get: jest.fn().mockReturnValue({
                    businessProfile: {
                        findFirst: jest.fn().mockRejectedValue(new Error('database unavailable')),
                    },
                }),
            },
        };
        const res = makeResponse();
        const next = jest.fn();

        await kybGate(req, res, next);

        expect(res.status).toHaveBeenCalledWith(503);
        expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'KYB_GATE_UNAVAILABLE' }));
        expect(next).not.toHaveBeenCalled();
    });

    test('continues only after a verified business is positively established', async () => {
        const req = {
            user: { id: 7 },
            app: {
                get: jest.fn().mockReturnValue({
                    businessProfile: {
                        findFirst: jest.fn().mockResolvedValue({ id: 'biz-1', kybStatus: 'VERIFIED', isSuspended: false }),
                    },
                }),
            },
        };
        const res = makeResponse();
        const next = jest.fn();

        await kybGate(req, res, next);

        expect(next).toHaveBeenCalledTimes(1);
        expect(req.businessProfile).toEqual({ id: 'biz-1', kybStatus: 'VERIFIED', isSuspended: false });
        expect(res.status).not.toHaveBeenCalled();
    });

    // Staff act for their employer, so the employer's suspension and
    // verification apply to them (they found no business of their own and
    // passed straight through). The gate finds the employer through the
    // employment, then reads its verification by id.
    const staffReq = (employerBusiness) => ({
        user: { id: 31 },
        app: {
            get: jest.fn().mockReturnValue({
                businessProfile: {
                    findFirst: jest.fn(async ({ where }) => (employerBusiness && where.id === employerBusiness.id ? employerBusiness : null)),
                },
                businessEmployee: {
                    findFirst: jest.fn(async ({ where }) => (where.userId === 31 && where.status === 'ACTIVE' && employerBusiness
                        ? { businessProfileId: employerBusiness.id, businessProfile: { id: employerBusiness.id } } : null)),
                },
            }),
        },
    });

    test("staff of a suspended business are stopped like its owner", async () => {
        const res = makeResponse();
        const next = jest.fn();
        await kybGate(staffReq({ id: 'biz-1', kybStatus: 'VERIFIED', isSuspended: true }), res, next);
        expect(res.status).toHaveBeenCalledWith(403);
        expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'BUSINESS_SUSPENDED' }));
        expect(next).not.toHaveBeenCalled();
    });

    test("staff of an unverified business are stopped like its owner", async () => {
        const res = makeResponse();
        const next = jest.fn();
        await kybGate(staffReq({ id: 'biz-1', kybStatus: 'PENDING', isSuspended: false }), res, next);
        expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'KYB_REQUIRED' }));
        expect(next).not.toHaveBeenCalled();
    });

    test('staff of a verified business continue, with the employer business on the request', async () => {
        const req = staffReq({ id: 'biz-1', kybStatus: 'VERIFIED', isSuspended: false });
        const res = makeResponse();
        const next = jest.fn();
        await kybGate(req, res, next);
        expect(next).toHaveBeenCalledTimes(1);
        expect(req.businessProfile.id).toBe('biz-1');
    });

    test('someone who neither owns a business nor works for one passes (not acting for a business)', async () => {
        const res = makeResponse();
        const next = jest.fn();
        await kybGate(staffReq(null), res, next);
        expect(next).toHaveBeenCalledTimes(1);
        expect(res.status).not.toHaveBeenCalled();
    });
});
