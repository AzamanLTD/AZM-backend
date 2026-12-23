'use strict';

// GET /api/business/:bizId/locations publishes the next 30 days of holiday /
// special hours per location, read-only, without the business's own note.

const { getPublicLocations, PUBLIC_HOURS_EXCEPTION_DAYS } = require('../services/businessLocationService');

test('upcoming hours exceptions are bounded to the next 30 days and carry no note', async () => {
    const prisma = {
        businessLocation: {
            findMany: jest.fn(async () => [{
                id: 'loc-1',
                label: 'Osu',
                hoursExceptions: [
                    { date: new Date('2026-12-24T00:00:00Z'), isClosed: false, openTime: '08:00', closeTime: '14:00' },
                    { date: new Date('2026-12-25T00:00:00Z'), isClosed: true, openTime: '08:00', closeTime: '18:00' },
                ],
            }]),
        },
    };
    const now = new Date('2026-12-07T23:30:00Z');
    const out = await getPublicLocations(prisma, { businessProfileId: 'biz-1', now });

    const args = prisma.businessLocation.findMany.mock.calls[0][0];
    expect(args.where).toEqual({ businessProfileId: 'biz-1', isActive: true });
    expect(args.select.hoursExceptions.where).toEqual({
        date: { gte: new Date('2026-12-07T00:00:00Z'), lt: new Date('2027-01-06T00:00:00Z') },
    });
    expect(PUBLIC_HOURS_EXCEPTION_DAYS).toBe(30);
    // The note is never selected.
    expect(args.select.hoursExceptions.select).not.toHaveProperty('note');

    expect(out[0]).not.toHaveProperty('hoursExceptions');
    expect(out[0].upcomingHoursExceptions).toEqual([
        { date: '2026-12-24', isClosed: false, openTime: '08:00', closeTime: '14:00' },
        { date: '2026-12-25', isClosed: true, openTime: null, closeTime: null },
    ]);
});

test('an overnight exception crosses the year without changing the next 30 days or exposing notes', async () => {
    const previous = { date: new Date('2026-12-31T00:00:00Z'), isClosed: false, openTime: '21:00', closeTime: '02:00' };
    const today = { date: new Date('2027-01-01T00:00:00Z'), isClosed: true };
    const findMany = jest.fn(async () => [
        { id: 'east', hoursExceptions: [{ ...previous, note: 'internal' }, today] },
        { id: 'west', hoursExceptions: [] },
    ]);
    const [east, west] = await getPublicLocations({ businessLocation: { findMany } }, {
        businessProfileId: 'business', now: new Date('2027-01-01T00:30:00Z'), includePreviousDay: true,
    });
    const selection = findMany.mock.calls[0][0].select.hoursExceptions;
    expect(selection.where.date).toEqual({ gte: previous.date, lt: new Date('2027-01-31T00:00:00Z') });
    expect(selection.select).not.toHaveProperty('note');
    expect(east.previousHoursException).toEqual({ ...previous, date: '2026-12-31' });
    expect(east.upcomingHoursExceptions).toEqual([{ date: '2027-01-01', isClosed: true, openTime: null, closeTime: null }]);
    expect(west.previousHoursException).toBeNull();
});
