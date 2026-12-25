// =============================================================================
// One person or business can never act as another by naming them in a request.
//
//   1. Who is acting is written AFTER the request body wherever a body is
//      spread into a call. `{ userId: req.user.id, ...req.body }` let a body
//      with its own userId win: an encryption key, a Smart Route, a story
//      highlight or a branch could be made under somebody else.
//   2. A right to answer time off counts at the business it was checked at.
//   3. A route uses a vehicle of the business's own fleet.
// =============================================================================
jest.mock('../src/config/logger', () => ({ error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() }));

const fs = require('fs');
const path = require('path');
const { TimeOffService } = require('../services/businessOS/timeOffService');
const { createLocation, updateLocation } = require('../services/businessLocationService');
const { ShiftService } = require('../services/businessOS/shiftService');

const root = path.join(__dirname, '..');
const filesIn = (dir) => fs.readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap((entry) => {
    const next = path.join(dir, entry.name);
    if (entry.isDirectory()) return filesIn(next);
    return entry.name.endsWith('.js') ? [next] : [];
});

test('no route or controller lets the request body name who is acting', () => {
    const offenders = [];
    for (const file of [...filesIn('controllers'), ...filesIn('routes')]) {
        const text = fs.readFileSync(path.join(root, file), 'utf8');
        // An id taken from the session, then the body spread over it.
        const wrong = /\b(userId|businessProfileId|ownerId|actorId|customerId|requesterId)\s*:[^{}]*?\.\.\.req\.(body|query)/g;
        for (const hit of text.matchAll(wrong)) offenders.push(`${file}: ${hit[0].replace(/\s+/g, ' ').slice(0, 90)}`);
    }
    expect(offenders).toEqual([]);
});

describe('time off is answered only at the business it was asked at', () => {
    const dbWith = (request) => ({
        user: { findUnique: jest.fn(async () => ({ role: 'USER' })) },
        businessProfile: { findUnique: jest.fn(async () => ({ userId: 1 })) },
        businessEmployee: { findFirst: jest.fn(async () => ({ id: 'emp-waiter', businessProfileId: 'biz-b' })) },
        timeOffRequest: { findUnique: jest.fn(async () => request), updateMany: jest.fn(async () => ({ count: 1 })) },
    });
    const waiting = { id: 'req-1', businessProfileId: 'biz-b', status: 'PENDING', employeeId: 'emp-colleague' };

    test.each(['approveTimeOff', 'rejectTimeOff'])('%s: a right held at A decides nothing at B', async (act) => {
        const db = dbWith(waiting);
        await expect(new TimeOffService(db)[act]('req-1', 7, 'no', 'biz-a')).rejects.toThrow('Time-off request not found.');
        expect(db.timeOffRequest.updateMany).not.toHaveBeenCalled();
    });

    test.each(['approveTimeOff', 'rejectTimeOff'])('%s: the same right at B does', async (act) => {
        const db = dbWith(waiting);
        await new TimeOffService(db)[act]('req-1', 7, 'yes', 'biz-b');
        expect(db.timeOffRequest.updateMany).toHaveBeenCalledTimes(1);
    });

    // The routes answer through workRequests.answerTimeOff now; the business
    // still comes from the right that was checked (people.actOf), never a body.
    test('both routes say which business the right was checked at', () => {
        const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
        for (const approve of [true, false]) {
            expect(read('routes/businessOSRoutes.js')).toMatch(new RegExp(`answerTimeOff\\(req\\.app, people\\.actOf\\(req\\), req\\.params\\.id, \\{ approve: ${approve}`));
        }
        for (const act of ['approveTimeOff', 'rejectTimeOff']) {
            expect(read('services/businessOS/workRequests.js')).toMatch(new RegExp(`${act}\\([^;]*act\\.businessProfileId\\)`));
        }
        expect(read('services/businessOS/people.js')).toMatch(/businessProfileId: req\.businessProfileId,/);
    });
});

describe('a branch', () => {
    test('is never saved with the word undefined for a name or an address', async () => {
        const db = { businessLocation: { count: jest.fn(async () => 0) }, $transaction: jest.fn() };
        await expect(createLocation(db, { businessProfileId: 'b', address: 'Osu' })).rejects.toThrow('Give this branch a name.');
        await expect(createLocation(db, { businessProfileId: 'b', label: 'Osu' })).rejects.toThrow('Give the address of this branch.');
        expect(db.$transaction).not.toHaveBeenCalled();
    });

    test('cannot have its name emptied later', async () => {
        const db = { businessLocation: { findFirst: jest.fn(async () => ({ id: 'l' })) }, $transaction: jest.fn() };
        await expect(updateLocation(db, { businessProfileId: 'b', locationId: 'l', updates: { label: '  ' } })).rejects.toThrow('Give this branch a name.');
        expect(db.$transaction).not.toHaveBeenCalled();
    });

    test('of another business cannot be put on a shift', async () => {
        const db = {
            businessEmployee: { findUnique: jest.fn(async () => ({ id: 'e', businessProfileId: 'b', status: 'ACTIVE' })) },
            businessLocation: { findFirst: jest.fn(async () => null) },
            $transaction: jest.fn(),
        };
        await expect(new ShiftService(db).createShift({ businessProfileId: 'b', employeeId: 'e', locationId: 'theirs' }))
            .rejects.toThrow('Location not found for this business.');
        expect(db.businessLocation.findFirst.mock.calls[0][0].where).toEqual({ id: 'theirs', businessProfileId: 'b' });
        expect(db.$transaction).not.toHaveBeenCalled();
    });
});
