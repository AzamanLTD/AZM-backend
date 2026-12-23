// =============================================================================
// Check-in answers (QR scan, AZM-ID search, direct check-in).
//
// Every failure answered 400 "bad request", so a database outage or a bug
// read to front-desk staff as "the guest's code is wrong". Now our own faults
// are a logged 500 with a generic message; booking-state refusals are 409;
// the signing key being unavailable is 503; the rest stay 400 with the
// service's own message.
// =============================================================================

jest.mock('../src/config/logger', () => ({ error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() }));
jest.mock('../services/qrCheckInService', () => ({ verifyAndCheckIn: jest.fn(), searchByAzamanId: jest.fn() }));
jest.mock('../services/reservationLifecycleService', () => ({ checkInReservation: jest.fn() }));
jest.mock('../services/stayPaymentService', () => ({ isPaidReservation: jest.fn(async () => false), qrCheckInRequiredError: jest.fn() }));
jest.mock('../middleware/requirePermission', () => ({
    resolveBusinessContext: jest.fn(),
    resolvePermissions: jest.fn(),
}));

const logger = require('../src/config/logger');
const qr = require('../services/qrCheckInService');
const lifecycle = require('../services/reservationLifecycleService');
const perms = require('../middleware/requirePermission');
const { checkInErrorResponse } = require('../utils/checkInErrors');
const ctrl = require('../controllers/marketplaceController');

const call = async (body, user = { id: 7 }) => {
    const prisma = { businessProfile: { findUnique: jest.fn(async ({ where }) => ({ id: where.id, userId: 7 })) } };
    const r = {}; r.status = jest.fn(() => r); r.json = jest.fn(() => r);
    await ctrl.businessCheckIn({ app: { get: () => prisma }, body, user }, r);
    return { status: r.status.mock.calls[0][0], body: r.json.mock.calls[0][0] };
};

beforeEach(() => {
    jest.clearAllMocks();
    perms.resolveBusinessContext.mockResolvedValue({ businessProfileId: 'bp-1', isBusinessOwner: true });
});

test('a database fault is a logged 500, not "bad request"', async () => {
    const dbDown = Object.assign(new Error("Can't reach database server"), { name: 'PrismaClientInitializationError' });
    qr.verifyAndCheckIn.mockRejectedValue(dbDown);
    const out = await call({ token: 'x.y' });
    expect(out.status).toBe(500);
    expect(out.body.code).toBe('CHECKIN_FAILED');
    expect(out.body.message).not.toMatch(/database/i);
    expect(logger.error).toHaveBeenCalled();
});

test('a programming error is a 500 too', async () => {
    qr.verifyAndCheckIn.mockRejectedValue(new TypeError("Cannot read properties of undefined (reading 'id')"));
    expect((await call({ token: 'x.y' })).status).toBe(500);
});

test("the guest's code refused stays 400 with the reason; used or not open is 409", async () => {
    qr.verifyAndCheckIn.mockRejectedValue(Object.assign(new Error('Token has expired.'), { code: 'QR_TOKEN_EXPIRED' }));
    expect(await call({ token: 'x.y' })).toEqual({ status: 400, body: { success: false, code: 'QR_TOKEN_EXPIRED', message: 'Token has expired.' } });
    qr.verifyAndCheckIn.mockRejectedValue(Object.assign(new Error('Already used.'), { code: 'QR_TOKEN_ALREADY_USED' }));
    expect((await call({ token: 'x.y' })).status).toBe(409);
});

test('a plain refusal from the service (wrong business, wrong state) stays 400', async () => {
    qr.verifyAndCheckIn.mockRejectedValue(new Error('This reservation does not belong to your business.'));
    const out = await call({ token: 'x.y' });
    expect(out.status).toBe(400);
    expect(out.body.message).toBe('This reservation does not belong to your business.');
});

test('the signing key unavailable is 503', () => {
    const out = checkInErrorResponse(Object.assign(new Error('x'), { code: 'QR_SIGNING_KEY_MISSING' }), null, 't');
    expect(out.status).toBe(503);
});

test('direct check-in by reservation id acts for the business, so front-desk staff can use it', async () => {
    perms.resolveBusinessContext.mockResolvedValue({ businessProfileId: 'bp-1', isBusinessOwner: false });
    perms.resolvePermissions.mockResolvedValue(['reservations.manage']);
    lifecycle.checkInReservation.mockResolvedValue({ id: 'r-1', status: 'CHECKED_IN' });
    const out = await call({ reservationId: 'r-1' }, { id: 31 });
    expect(out.status).toBe(200);
    expect(lifecycle.checkInReservation.mock.calls[0][1]).toEqual({ reservationId: 'r-1', businessProfileId: 'bp-1' });
});

test('someone who checks in for no business is refused before anything is checked in', async () => {
    perms.resolveBusinessContext.mockResolvedValue(null);
    const out = await call({ reservationId: 'r-1' }, { id: 99 });
    expect(out.status).toBe(403);
    expect(out.body.code).toBe('NOT_PERMITTED');
    expect(lifecycle.checkInReservation).not.toHaveBeenCalled();
});
