'use strict';

// What a map pin needs from GET /api/business/search/nearby: the picture,
// whether the branch is open now, and whether it has Azaman Presence.

const { openStateAt, cleanWeek, cleanSpecialDay } = require('../services/openStateService');
const { searchNearby, listMyLocations } = require('../services/businessLocationService');

const hours = { mon: '8:00-22:00', tue: '20:00-02:00', wed: '08:00-17:00' };
// 21 Dec 2026 is a Monday. Accra is UTC+0.
const at = (day, time) => new Date(`2026-12-${day}T${time}:00.000Z`);

describe('hours a branch may keep', () => {
  test('a week keeps the seven days and nothing else, written one way', () => {
    expect(cleanWeek({ mon: '8:00-22:00', tue: 'Closed', wed: '00:00-24:00', thu: null, holiday: 'yes' }))
      .toEqual({ mon: '08:00-22:00', tue: 'closed', wed: '00:00-24:00' });
    expect(cleanWeek(null)).toBeNull();
    expect(cleanWeek({})).toBeNull();
  });

  test.each([['late'], ['08:00'], ['09:00-09:00'], ['24:00-08:00'], ['08:00-24:30'], [8]])('refuses %s', (mon) => {
    expect(() => cleanWeek({ mon })).toThrow(expect.objectContaining({ status: 400, code: 'HOURS_NOT_CLEAR' }));
  });

  test('a special day is closed, or has both times', () => {
    expect(cleanSpecialDay({ date: '2027-03-06', isClosed: true, openTime: '08:00' }))
      .toEqual({ date: new Date('2027-03-06T00:00:00.000Z'), isClosed: true, openTime: null, closeTime: null });
    expect(cleanSpecialDay({ date: '2027-03-06', openTime: '9:00', closeTime: '13:00' }))
      .toMatchObject({ isClosed: false, openTime: '09:00', closeTime: '13:00' });
    for (const wrong of [{}, { date: 'soon', isClosed: true }, { date: '2027-02-30', isClosed: true }, { date: '2027-03-06' }, { date: '2027-03-06', openTime: '09:00' }]) {
      expect(() => cleanSpecialDay(wrong)).toThrow(expect.objectContaining({ code: 'HOURS_NOT_CLEAR' }));
    }
  });
});

describe('the branches as their business sees them', () => {
  test('each says whether it is open now, and its special days from today on', async () => {
    const day = (id, date, more) => ({ id, date: new Date(`${date}T00:00:00.000Z`), isClosed: false, openTime: null, closeTime: null, note: null, ...more });
    const prisma = { businessLocation: { findMany: jest.fn(async () => [{
      id: 'l1', operatingHours: hours, tables: [],
      hoursExceptions: [day('e0', '2026-12-20', { isClosed: true }), day('e1', '2026-12-21', { isClosed: true, note: 'Stocktaking' }), day('e2', '2026-12-25', { openTime: '09:00', closeTime: '13:00' })],
    }]) } };
    const [branch] = await listMyLocations(prisma, { businessProfileId: 'b1', now: at('21', '12:00') });
    expect(branch.openState).toBe('closed');
    expect(branch.specialDays).toEqual([
      { id: 'e1', note: 'Stocktaking', date: '2026-12-21', isClosed: true, openTime: null, closeTime: null },
      { id: 'e2', note: null, date: '2026-12-25', isClosed: false, openTime: '09:00', closeTime: '13:00' },
    ]);
    expect(branch).not.toHaveProperty('hoursExceptions');
    expect(prisma.businessLocation.findMany.mock.calls[0][0].include.tables.omit).toEqual({ scanToken: true });
  });
});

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

  test('a day written as closed is closed, and the late hours of the day before still count', () => {
    const operatingHours = { sun: '20:00-02:00', mon: 'closed' };
    expect(openStateAt({ operatingHours }, at('21', '01:00'))).toBe('open');
    expect(openStateAt({ operatingHours }, at('21', '12:00'))).toBe('closed');
  });

  test('a whole day is 00:00-24:00', () => {
    expect(openStateAt({ operatingHours: { mon: '00:00-24:00' } }, at('21', '23:59'))).toBe('open');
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
