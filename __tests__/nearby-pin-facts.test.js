'use strict';

// What a map pin needs from GET /api/business/search/nearby: the picture,
// whether the branch is open now, and whether it has Azaman Presence.

const { openStateAt } = require('../services/openStateService');
const { searchNearby } = require('../services/businessLocationService');

const hours = { mon: '8:00-22:00', tue: '20:00-02:00', wed: '08:00-17:00' };
// 21 Dec 2026 is a Monday. Accra is UTC+0.
const at = (day, time) => new Date(`2026-12-${day}T${time}:00.000Z`);

describe('openStateAt', () => {
  test.each([
    ['inside the day window', '21', '08:00', 'open'],
    ['before opening', '21', '07:59', 'closed'],
    ['at closing time', '21', '22:00', 'closed'],
    ['late window before midnight', '22', '23:30', 'open'],
    ['late window after midnight', '23', '01:59', 'open'],
    ['after the late window', '23', '02:00', 'closed'],
    ['a day with no hours', '24', '12:00', 'unknown'],
  ])('%s', (_, day, time, state) => {
    expect(openStateAt({ operatingHours: hours }, at(day, time))).toBe(state);
  });

  test('hours that are missing or unreadable are unknown', () => {
    for (const operatingHours of [null, {}, { mon: 'late' }, { mon: '25:00-26:00' }, { mon: 8 }]) {
      expect(openStateAt({ operatingHours }, at('21', '12:00'))).toBe('unknown');
    }
  });

  test('a holiday closes the day, and ends the night before', () => {
    const closed = (date) => ({ date: new Date(`${date}T00:00:00.000Z`), isClosed: true });
    expect(openStateAt({ operatingHours: hours, hoursExceptions: [closed('2026-12-21')] }, at('21', '12:00'))).toBe('closed');
    expect(openStateAt({ operatingHours: hours, hoursExceptions: [closed('2026-12-22')] }, at('23', '01:00'))).toBe('closed');
    // Closed today does not cut short the window that began last night.
    expect(openStateAt({ operatingHours: hours, hoursExceptions: [closed('2026-12-23')] }, at('23', '01:00'))).toBe('open');
  });

  test('special hours replace the weekly ones', () => {
    const special = { date: new Date('2026-12-21T00:00:00.000Z'), isClosed: false, openTime: '10:00', closeTime: '12:00' };
    expect(openStateAt({ operatingHours: hours, hoursExceptions: [special] }, at('21', '09:00'))).toBe('closed');
    expect(openStateAt({ operatingHours: hours, hoursExceptions: [special] }, at('21', '11:00'))).toBe('open');
    expect(openStateAt({ operatingHours: null, hoursExceptions: [special] }, at('21', '11:00'))).toBe('open');
  });
});

describe('searchNearby', () => {
  const row = (id, shop = {}) => ({
    id, latitude: '5.60', longitude: '-0.18', operatingHours: hours, hoursExceptions: [],
    businessProfile: { id: `shop-${id}`, coverPhotoUrl: 'https://img/cover.jpg', brandAccentColor: '#112233', storefrontDisabled: false, ...shop },
  });
  const db = ({ rows, enabled = true, beacons = async () => [{ locationId: 'a' }] }) => ({
    businessLocation: { findMany: jest.fn(async () => rows) },
    presenceBeacon: { findMany: jest.fn(beacons) },
    $queryRawUnsafe: jest.fn(async () => [{ enabled }]),
  });
  const near = { lat: 5.6, lng: -0.18, now: at('21', '12:00') };

  test('each row says open or closed, Presence or not, and has its picture', async () => {
    const prisma = db({ rows: [row('a'), row('b')] });
    const { locations } = await searchNearby(prisma, near);
    expect(locations.map((l) => [l.id, l.openState, l.hasPresence])).toEqual([['a', 'open', true], ['b', 'open', false]]);
    expect(locations[0].businessProfile).toEqual({ id: 'shop-a', coverPhotoUrl: 'https://img/cover.jpg', brandAccentColor: '#112233' });
    expect(locations[0]).not.toHaveProperty('hoursExceptions');
    expect(prisma.presenceBeacon.findMany.mock.calls[0][0].where).toMatchObject({ isActive: true, retiredAt: null });
  });

  test('paused and hidden shops are left out by the query', async () => {
    const prisma = db({ rows: [] });
    await searchNearby(prisma, near);
    expect(prisma.businessLocation.findMany.mock.calls[0][0].where.businessProfile)
      .toMatchObject({ isSuspended: false, isPausedByOwner: false, isPubliclyDiscoverable: true });
    expect(prisma.presenceBeacon.findMany).not.toHaveBeenCalled();
  });

  test('a switched-off store page lends no picture or colour', async () => {
    const { locations } = await searchNearby(db({ rows: [row('a', { storefrontDisabled: true })] }), near);
    expect(locations[0].businessProfile).toMatchObject({ coverPhotoUrl: null, brandAccentColor: null });
  });

  test('no Presence marks while Presence is off or cannot be read', async () => {
    const off = db({ rows: [row('a')], enabled: false });
    expect((await searchNearby(off, near)).locations[0].hasPresence).toBe(false);
    expect(off.presenceBeacon.findMany).not.toHaveBeenCalled();
    const broken = db({ rows: [row('a')], beacons: async () => { throw new Error('down'); } });
    expect((await searchNearby(broken, near)).locations[0].hasPresence).toBe(false);
  });
});
