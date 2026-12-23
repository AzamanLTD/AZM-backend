// =============================================================================
// Fee Lab: the limits on what a hotel may keep (stays.hotelPenalties).
// A new publishable kind, 'feeLimit', stored as AdminMoneySettingRevision rows
// (kind 'bps'); the live value is the newest revision, or the default.
// =============================================================================

jest.mock('../src/config/logger', () => ({ error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() }));

const feeLab = require('../services/feeLabService');
const catalog = require('../src/lib/feeLabCatalog');

const dbWith = (rows) => ({
    globalSettings: { findUnique: jest.fn(async () => ({ id: 1 })) },
    adminMoneySettingRevision: {
        findMany: jest.fn(async ({ where }) => rows.filter((r) => where.key.in.includes(r.key))),
    },
});

const point = (points) => points.find((p) => p.id === 'stays.hotelPenalties');

test('the limits are in the catalog, publishable, up to 100%', () => {
    const late = catalog.paramByKey('stayPenalty.maxLateCancelBps');
    const noShow = catalog.paramByKey('stayPenalty.maxNoShowBps');
    expect(late && noShow).toBeTruthy();
    expect(catalog.isPublishable(late)).toBe(true);
    expect([late.min, late.max, late.unit]).toEqual([0, 10000, 'bps']);
});

test('live values: the default until Azaman sets one, then the newest revision', async () => {
    const before = point(await feeLab.readCatalog(dbWith([])));
    expect(before.params.map((p) => p.live)).toEqual([1000, 1000]);
    const after = point(await feeLab.readCatalog(dbWith([
        { key: 'stayPenalty.maxNoShowBps', kind: 'bps', valueInt: 2500, effectiveAt: new Date(), createdAt: new Date() },
    ])));
    expect(after.params.map((p) => p.live)).toEqual([1000, 2500]);
});

test('a value above 100% or not whole is refused before anything is written', () => {
    const reason = 'Ghana market review, November';
    expect(() => feeLab.precheck({ changes: [{ key: 'stayPenalty.maxNoShowBps', from: 1000, to: 10001 }], reason })).toThrow();
    expect(() => feeLab.precheck({ changes: [{ key: 'stayPenalty.maxNoShowBps', from: 1000, to: 12.5 }], reason })).toThrow();
    expect(feeLab.precheck({ changes: [{ key: 'stayPenalty.maxNoShowBps', from: 1000, to: 2500 }], reason }).planned[0].to).toBe(2500);
});
