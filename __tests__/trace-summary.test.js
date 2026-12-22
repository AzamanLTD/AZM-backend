const { cleanSummary, getSummary } = require('../src/observability/traceSummary');
const row = { Samples: 8, ClientErrors: 2, ServerErrors: 1, P95Millis: 20.5 };
const sample = { sampled: true, lookbackMinutes: 15, traceLimit: 100, areas: { shop: row } };
const original = process.env.LOCAL_TRACE_SUMMARY;
afterEach(() => {
    jest.restoreAllMocks();
    if (original == null) delete process.env.LOCAL_TRACE_SUMMARY;
    else process.env.LOCAL_TRACE_SUMMARY = original;
});
test('only known aggregates reach the operator', () => {
    expect(cleanSummary({ ...sample, traces: ['private'], areas: { shop: { ...row, raw: 'private' } } })).toEqual(sample);
    expect(cleanSummary({ ...sample, areas: { private: row } })).toBeNull();
    for (const change of [{ Samples: 0 }, { ServerErrors: 7 }, { ClientErrors: null }, { P95Millis: Infinity }]) {
        expect(cleanSummary({ ...sample, areas: { shop: { ...row, ...change } } })).toBeNull();
    }
});
test('off by default, fixed destination and no fallback to invented measurements', async () => {
    const read = jest.spyOn(global, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify(sample)))
        .mockRejectedValueOnce(new Error('secret'));
    const res = { set: jest.fn(), sendStatus: jest.fn(), status: jest.fn().mockReturnThis(), json: jest.fn() };
    delete process.env.LOCAL_TRACE_SUMMARY;
    await getSummary({}, res);
    expect(res.sendStatus).toHaveBeenCalledWith(404);
    expect(read).not.toHaveBeenCalled();
    process.env.LOCAL_TRACE_SUMMARY = '1';
    await getSummary({}, res);
    expect(read).toHaveBeenCalledWith('http://127.0.0.1:53121/summary', expect.objectContaining({ redirect: 'error' }));
    expect(res.json).toHaveBeenCalledWith({ success: true, data: sample });
    await getSummary({}, res);
    expect(res.status).toHaveBeenCalledWith(503);
    expect(res.set).toHaveBeenCalledWith('Cache-Control', 'private, no-store');
    expect(JSON.stringify(res.json.mock.calls)).not.toContain('secret');
});
