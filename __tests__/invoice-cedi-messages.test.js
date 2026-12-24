// Every message about a cedi bill speaks in exact cedis: never USDC, and never
// the 0.00 its USDC columns hold. No database.
const { buildInvoiceEmail } = require('../services/emailService');
const { billText } = require('../services/merchantCediText');
const invoiceSvc = require('../services/businessInvoiceService');

jest.mock('../services/businessActor', () => ({
    resolveBusinessActor: jest.fn(async () => ({ businessProfileId: 'b1', permissions: ['*'] })),
    actorProfile: jest.fn(async () => ({ id: 'b1', userId: 7, businessName: 'Makola Trading Co.' })),
    hasPermission: () => true,
}));

const cediBill = {
    id: 'i1', invoiceRef: 'INV-261224-AB12', customerId: 9, currency: 'GHS', status: 'SENT',
    billTotalGhs: '1788', billTotalUsdc: '0',
    lineItems: [{ description: 'Kente <b>cushion</b>', quantity: 2, unitPrice: '85', lineTotal: '170', lineTotalGhs: '170' }],
};
const flush = () => new Promise((resolve) => setImmediate(resolve));

describe('a cedi bill in words', () => {
    test('is exact cedis; a USDC bill keeps its own; an unknown total is no amount', () => {
        expect(billText(cediBill)).toBe('GH₵ 1,788.00');
        expect(billText({ currency: null, billTotalUsdc: '12.5' })).toBe('12.50 USDC');
        expect(billText({ currency: 'GHS', billTotalGhs: null, billTotalUsdc: '0' })).toBeNull();
    });

    test('the email is in cedis, says who is paid, and treats typed text as text', () => {
        const { html, text } = buildInvoiceEmail({
            businessName: 'Ama & Sons', customerName: 'kelvin', invoiceRef: cediBill.invoiceRef, currency: 'GHS',
            billTotal: cediBill.billTotalGhs, lineItems: cediBill.lineItems, invoiceUrl: 'https://example.test/bills/i1',
        });
        for (const body of [html, text]) {
            expect(body).toContain('GH₵ 1,788.00');
            expect(body).not.toMatch(/USDC|\$|0\.00(?!\d)(?<!\d0\.00)/);
            expect(body).toContain('Azaman does not take this payment');
        }
        expect(html).toContain('GH₵ 170.00');
        expect(html).toContain('Ama &amp; Sons');
        expect(html).not.toContain('<b>cushion</b>');
        expect(html).not.toContain('Pay Invoice');
    });

    test('an older USDC bill is still written in USDC, with its line totals', () => {
        const { html, text } = buildInvoiceEmail({
            businessName: 'A', customerName: 'k', invoiceRef: 'INV-1', currency: null, billTotal: '12.5',
            lineItems: [{ description: 'x', quantity: 1, lineTotal: '12.5' }], invoiceUrl: 'u',
        });
        expect(text).toContain('12.50 USDC');
        expect(html).not.toContain('0.00');
        expect(html).toContain('Pay Invoice');
    });

    test('sending one tells the customer in cedis, in the notice and the live event', async () => {
        jest.spyOn(invoiceSvc, 'sendInvoice').mockResolvedValue(cediBill);
        const sendNotification = jest.fn(async () => {});
        const emit = jest.fn();
        const values = { prisma: {}, socketio: { to: () => ({ emit }) }, notificationService: { sendNotification } };
        const res = { status() { return this; }, json: jest.fn() };
        await require('../controllers/businessInvoiceController').sendInvoice({
            app: { get: (k) => values[k] }, user: { id: 7 }, params: { invoiceId: 'i1' },
        }, res);
        await flush();
        expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
        expect(sendNotification.mock.calls[0][0].body).toBe('Makola Trading Co. sent you a bill for GH₵ 1,788.00');
        expect(emit).toHaveBeenCalledWith('invoice_received', expect.objectContaining({
            currency: 'GHS', billTotalGhs: '1788.00', billTotalUsdc: null,
        }));
    });
});
