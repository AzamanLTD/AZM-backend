'use strict';

const { ShiftService } = require('../services/businessOS/shiftService');

test.each([undefined, 'work-a', 'work-b'])('schedule and cover use the same workplace filter (%s)', async businessProfileId => {
    const shift = { findMany: jest.fn().mockResolvedValue([]) };
    const shiftSwap = { findMany: jest.fn().mockResolvedValue([]) };
    const service = new ShiftService({ shift, shiftSwap });
    await service.getUserSchedule(45, { businessProfileId });
    await service.getUserShiftSwaps(45, businessProfileId);
    const scope = businessProfileId ? { businessProfileId } : {};
    expect(shift.findMany.mock.calls[0][0].where).toEqual({ userId: 45, ...scope });
    expect(shiftSwap.findMany.mock.calls[0][0].where).toEqual({
        OR: [{ requestingUserId: 45 }, { claimingUserId: 45 }], ...scope,
    });
});
