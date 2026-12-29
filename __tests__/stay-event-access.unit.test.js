'use strict';

const { authoriseDoor, withStayEventAccess, RIGHT } = require('../services/access/stayEventAccess');

const hotelId = 'hotel-a';
const actor = { user: { id: 7 }, headers: { 'x-azaman-business': hotelId } };
const denial = { status: 403, code: 'EVENT_PERMISSION' };
const hotel = { userId: 3, category: 'HOSPITALITY', isSuspended: false };
const role = { businessProfileId: hotelId, permissions: [RIGHT] };
const door = { businessProfileId: hotelId, role, locationId: null };
const employee = {
    status: 'ACTIVE', role: 'SECURITY', businessProfileId: hotelId, businessProfile: hotel,
    permissions: [RIGHT, 'shifts.view'], roleAssignments: [],
};
function database(changes = {}) {
    return {
        businessProfile: { findFirst: jest.fn(async () => hotel) },
        businessEmployee: { findUnique: jest.fn(async () => ({ ...employee, ...changes })) },
    };
}
const profile = db => withStayEventAccess(db, {
    userId: actor.user.id, businessProfileId: hotelId, permissions: employee.permissions,
});

test('a testing administrator and a mismatched hotel selection are refused before looking up the venue', async () => {
    const db = database();
    await expect(authoriseDoor(db, {
        ...actor, user: { ...actor.user, role: 'ADMIN' }, adminBusinessScope: { businessProfileId: hotelId },
    }, hotelId)).rejects.toMatchObject(denial);
    await expect(authoriseDoor(db, actor, 'hotel-b')).rejects.toMatchObject(denial);
    await expect(authoriseDoor(db, { user: actor.user }, hotelId)).rejects.toMatchObject(denial);
    expect(db.businessProfile.findFirst).not.toHaveBeenCalled();
});

test.each([
    ['an archived role', { role: { ...role, archivedAt: new Date() } }],
    ['an assignment from another hotel', { businessProfileId: 'hotel-b' }],
    ['a role from another hotel', { role: { ...role, businessProfileId: 'hotel-b' } }],
    ['a future start', { startsAt: new Date('2100-01-01T00:00:00Z') }],
    ['a restricted door', { locationId: 'annex' }],
    ['a revoke', { revokes: [RIGHT] }],
])('%s keeps the door out of the profile and blocks attendance', async (_name, changes) => {
    const db = database({ roleAssignments: [{ ...door, ...changes }] });
    await expect(profile(db)).resolves.toEqual(['shifts.view']);
    await expect(authoriseDoor(db, actor, hotelId)).rejects.toMatchObject(denial);
});

test('another business-wide job does not turn an outlet grant into a hotel-wide right', async () => {
    const db = database({ roleAssignments: [
        { ...door, locationId: 'annex' },
        { ...door, role: { ...role, permissions: ['marketing.publish'] } },
    ] });
    await expect(profile(db)).resolves.toEqual(['shifts.view']);
    await expect(authoriseDoor(db, actor, hotelId)).rejects.toMatchObject(denial);
});

test('a grant expiring while a scanner waits is checked again at the event time', async () => {
    const expiresAt = new Date(Date.now() + 60000);
    const db = database({ roleAssignments: [{ ...door, expiresAt }] });
    await expect(profile(db)).resolves.toEqual(employee.permissions);
    const checkAt = await authoriseDoor(db, actor, hotelId);
    expect(() => checkAt(new Date(+expiresAt - 1))).not.toThrow();
    expect(() => checkAt(expiresAt)).toThrow(expect.objectContaining(denial));
});
