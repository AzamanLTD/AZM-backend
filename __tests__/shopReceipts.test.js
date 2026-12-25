'use strict';

// Exercise the real receipt decisions. Replace private storage and supply
// transaction results in query order without opening a database connection.
jest.mock('../services/externalPaymentStore', () => ({
    seal: JSON.stringify,
    read: JSON.parse,
    checked: fn => fn(),
    reject: status => { throw Object.assign(new Error('Unavailable'), { status }); },
}));
const { configure, approve, payment } = require('../services/shopReceipts');

const owner = 10;
const buyer = 11;
const reviewer = 12;
const order = { business: 'shop', buyer, amount: '45.00', orderRef: 'A1', status: 'AWAITING_PAYMENT' };
const account = { revision: 'approved', details: JSON.stringify({ type: 'MOMO', holder: 'Store' }) };
const accepted = { ...order, owner, outlet: 'north', orderId: 'order', version: 1, revision: 'approved' };
const proof = { sender: 'Buyer', amount: order.amount, paidAt: '2026-12-20T12:00:00Z', reference: 'ref' };
const reported = { ...accepted, version: 2, payload: JSON.stringify({
    status: 'AWAITING_RECIPIENT', recipient: String(owner), amount: order.amount, version: 2, proof,
}) };
const confirm = { type: 'CONFIRM', received: order.amount, checkedExternally: true };

function transaction(...rows) {
    const tx = { $queryRaw: jest.fn(), $executeRaw: jest.fn().mockResolvedValue(1) };
    for (const row of rows) tx.$queryRaw.mockResolvedValueOnce(row ? [row] : []);
    return tx;
}

function lookup(row, method = account) {
    return [order, { userId: owner }, method, row, ...(!row ? [null] : [])];
}

test.each([
    ['before acceptance', null, account],
    ['before approval', accepted, null],
    ['after a change', accepted, { ...account, revision: 'new' }],
])('withholds receiving details %s', async (_, row, method) => {
    const tx = transaction(...lookup(row, method), null);
    await expect(payment(tx, buyer, 'order', 'read')).resolves.toEqual({ waiting: true, orderRef: 'A1' });
    expect(tx.$queryRaw.mock.calls[2][0].join('?')).toContain('AND approved');
});

test('the customer sees the authorised method alongside the agreed amount', async () => {
    const tx = transaction(...lookup(accepted));
    await expect(payment(tx, buyer, 'order', 'read')).resolves.toMatchObject({
        record: { amount: '45.00', destination: { type: 'MOMO' }, status: 'AWAITING_PROOF' },
    });
});

test('the owner cannot accept a different total and is prompted when setup is missing', async () => {
    const tx = transaction(...lookup(null, null), ...lookup(null, null), { id: 'north' });
    await expect(payment(tx, owner, 'order', 'accept', { amount: '46.00', outlet: 'north' }))
        .rejects.toMatchObject({ status: 409 });
    expect(tx.$executeRaw).not.toHaveBeenCalled();
    await expect(payment(tx, owner, 'order', 'accept', { amount: '45.00', outlet: 'north' }))
        .resolves.toEqual({ setupRequired: true });
});

test('a receipt image is only a report and cannot confirm an order', async () => {
    const tx = transaction(...lookup(accepted), ...lookup(reported));
    await payment(tx, buyer, 'order', 'proof', { ...proof, revision: 'approved' },
        { mimetype: 'image/png', buffer: Buffer.from('fixture') });
    expect(JSON.parse(tx.$executeRaw.mock.calls[0][2]).status).toBe('AWAITING_RECIPIENT');
    expect(tx.$executeRaw.mock.calls[1][2]).toBe('AWAITING_RECIPIENT');
});

test('the employee needs a current grant for this outlet and cannot edit the account', async () => {
    const tx = transaction(...lookup(reported), null, { userId: owner });
    await expect(payment(tx, reviewer, 'order', 'review', confirm)).rejects.toMatchObject({ status: 403 });
    expect(tx.$queryRaw.mock.calls[4].slice(1)).toEqual(['north', reviewer, owner, 'shop']);
    await expect(configure(tx, reviewer, 'shop', { method: {} })).rejects.toMatchObject({ status: 403 });
    expect(tx.$executeRaw).not.toHaveBeenCalled();
});

test.each([
    { ...confirm, checkedExternally: false },
    { type: 'DISPUTE' },
    { type: 'DISPUTE', reason: 'OTHER', note: ' ' },
    { type: 'DISPUTE', reason: 'LESS', received: '49.00' },
])('refuses an incomplete or inconsistent decision %j', async decision => {
    const tx = transaction(...lookup(reported));
    await expect(payment(tx, owner, 'order', 'review', decision)).rejects.toThrow();
    expect(tx.$executeRaw).not.toHaveBeenCalled();
});

test.each([
    [owner, confirm, 'RECIPIENT_CONFIRMED', null],
    [reviewer, { type: 'DISPUTE', reason: 'LESS', received: '40.00' }, 'DISPUTED', 'staff'],
    [reviewer, confirm, 'RECIPIENT_CONFIRMED', 'staff'],
])('records actor %s and outlet on %j', async (actor, decision, status, employee) => {
    const access = employee ? [{ id: employee }] : [];
    const tx = transaction(...lookup(reported), ...access, ...lookup(reported), ...access);
    await payment(tx, actor, 'order', 'review', decision);
    const [update, activity] = tx.$executeRaw.mock.calls;
    expect(JSON.parse(update[1])).toMatchObject({ reviewedBy: String(actor), status });
    expect(activity[0].join('?')).toContain('INSERT INTO "ShopPaymentActivity"');
    expect(activity.slice(1)).toEqual([actor, status, 'shop', 'north', 'order', employee,
        'approved', decision.received, decision.reason ?? null]);
});

test('only the owner can grant and revoke review for a named employee and outlet', async () => {
    const tx = transaction({ userId: owner }, { userId: reviewer }, { userId: owner }, { userId: owner });
    const scope = { employee: 'staff', outlet: 'north' };
    await configure(tx, owner, 'shop', { ...scope, grant: true });
    await configure(tx, owner, 'shop', { ...scope, grant: false });
    await expect(configure(tx, reviewer, 'shop', { ...scope, grant: true })).rejects.toMatchObject({ status: 403 });
    const [grant, granted, revoke, revoked] = tx.$executeRaw.mock.calls;
    expect(grant.slice(1)).toEqual(['staff', 'north', owner, reviewer]);
    expect(granted[2]).toBe('GRANTED');
    expect(revoke.slice(1)).toEqual(['shop', 'staff', 'north']);
    expect(revoked[2]).toBe('REVOKED');
});

test('editing receiving details resets approval and a stale revision cannot be approved', async () => {
    const tx = transaction({ userId: owner }, { userId: owner });
    const result = await configure(tx, owner, 'shop', { method: { type: 'MOMO' } });
    expect(result.approved).toBe(false);
    // Every version is kept beside, for the payments made to it; the writes that change something are counted without that.
    const keeps = (sql) => sql.includes('"ShopReceivingAccountVersion"');
    const statements = () => tx.$executeRaw.mock.calls.map(([sql]) => sql.join('?'));
    const changes = () => statements().filter((sql) => !keeps(sql));
    expect(changes()[0]).toContain('approved=false');
    expect(statements().map(keeps)).toEqual([true, false, true, false]);
    tx.$executeRaw.mockResolvedValueOnce(0).mockResolvedValueOnce(0);
    await expect(approve(tx, 13, 'shop', 'stale', true)).rejects.toMatchObject({ status: 409 });
    expect(changes()).toHaveLength(3);
});

describe('a discounted quote for one direct order', () => {
    const quote = { owner, buyer, original: order.amount, total: '35.99', outlet: 'north',
        version: 2, status: 'SENT', expiresAt: '2027-01-02T10:00:00.000Z' };
    const txFor = (q = quote, method = account) =>
        transaction(order, { userId: owner }, method, null, q, { id: 'north' });
    const offer = { version: 2, amount: order.amount, outlet: 'north', total: '33.10' };
    const accept = { version: 2, decision: 'ACCEPTED' };
    const statements = tx => tx.$executeRaw.mock.calls.map(([sql]) => sql.join('?')).join(' ');

    test('a new version supersedes the old terms without changing prices or revealing a method', async () => {
        const tx = txFor();
        await expect(payment(tx, owner, 'order', 'quote', offer)).resolves.toEqual({ version: 3, setupRequired: false, quoteRecipient: buyer });
        expect(statements(tx)).toContain('SUPERSEDED');
        expect(statements(tx)).toContain("INTERVAL '24 hours'");
        expect(statements(tx)).not.toMatch(/BusinessOrder|BusinessProduct|ShopReceipt"/);
        expect(tx.$executeRaw.mock.calls[1].slice(1)).toEqual(['order', 3, owner, buyer, 'north', '45.00', '33.10']);
    });
    test('only shows the price comparison while customer acceptance is pending', async () => {
        const result = await payment(txFor(), buyer, 'order', 'read');
        expect(result).toEqual({waiting:true,orderRef:'A1',quote:{original:'45.00',total:'35.99',discount:'9.01',
            version:2,status:'SENT',expiresAt:quote.expiresAt,outlet:'north'}});
    });
    test.each([
        [buyer,'quote',offer], [reviewer,'quote',offer], [owner,'quote',{...offer,total:'46.00'}],
        [owner,'quote',{...offer,version:1}], [owner,'accept',offer], [owner,'decision',accept],
        [reviewer,'decision',accept], [buyer,'decision',{...accept,version:1}],
    ])('refuses an unauthorised or stale action %s %s', async (actor,op,input) => {
        const tx = txFor();
        await expect(payment(tx,actor,'order',op,input)).rejects.toThrow();
        expect(tx.$executeRaw).not.toHaveBeenCalled();
    });
    test.each(['EXPIRED','DECLINED','ACCEPTED'])('cannot accept a %s quote',async status=>{
        const tx=txFor({...quote,status});
        await expect(payment(tx,buyer,'order','decision',accept)).rejects.toMatchObject({status:409});
        expect(tx.$executeRaw).not.toHaveBeenCalled();
    });
    test('an expiry while waiting for a write aborts the transaction', async () => {
        const tx = txFor();
        tx.$executeRaw.mockResolvedValueOnce(0);
        await expect(payment(tx,buyer,'order','decision',accept)).rejects.toMatchObject({status:409});
        expect(statements(tx)).not.toContain('ShopReceipt');
    });
    test.each([account,null])('only the saved total becomes payable, subject to account approval',async method=>{
        const tx=txFor(quote,method);
        await expect(payment(tx,buyer,'order','decision',accept)).resolves.toEqual({...accept,setupRequired:!method});
        expect(tx.$executeRaw.mock.calls[2].slice(1)).toEqual(['35.99','order','45.00']);
        expect(tx.$executeRaw.mock.calls[3].slice(1)).toEqual(['order','shop',buyer,owner,'north','35.99',method?.revision??null]);
        expect(statements(tx)).not.toMatch(/PAID|Wallet|BusinessProduct/);
    });
    test('accepted terms remain readable while approval is pending without showing a destination',async()=>{
        const tx=transaction({...order,amount:quote.total},{userId:owner},null,
            {...accepted,amount:quote.total,revision:null},{...quote,status:'ACCEPTED'});
        const result=await payment(tx,buyer,'order','read');
        expect(result).toMatchObject({waiting:true,quote:{status:'ACCEPTED',total:'35.99'}});
        expect(result.record).toBeUndefined();
    });
    test('declining records the decision without creating payment instructions',async()=>{
        const tx=txFor();
        const input={version:2,decision:'DECLINED'};
        await expect(payment(tx,buyer,'order','decision',input)).resolves.toEqual(input);
        expect(statements(tx)).not.toMatch(/BusinessOrder|ShopReceipt"/);
    });
});
