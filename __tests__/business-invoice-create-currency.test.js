// =============================================================================
// POST /api/business/invoices carries the bill's currency.
//
// The controller read customerId, lines, taxes and the note from the request
// but dropped `currency`, so a cedi invoice from the business portal was saved
// as an untagged USDC bill carrying cedi figures: a 130 GHS meal billed as
// 130 USDC, about thirteen times the price. The portal voids such invoices at
// once, so no invoice could be raised from it.
//
// Now `currency` is read, checked (GHS or USDC; nothing keeps the USDC bill as
// before) and handed to the invoice service, and a key replayed with a
// different currency is refused as a different bill.
//
// This runs the real controller, creation boundary and invoice service against
// a stub Prisma that refuses fields the schema lacks.
// =============================================================================

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/webhookEmitter', () => ({ emitWebhookEvent: jest.fn() }));
jest.mock('../services/businessActor', () => ({
    resolveBusinessActor: jest.fn(async () => ({ businessProfileId: 'bp-1' })),
    actorProfile: jest.fn(async () => ({ id: 'bp-1', isSuspended: false })),
}));

const { Prisma } = require('@prisma/client');
const { schemaCheckedPrisma } = require('./helpers/schemaCheckedPrisma');
const controller = require('../controllers/businessInvoiceController');

const LINES = [{ description: 'Jollof and chicken', quantity: 2, unitPrice: '65.00' }];

function makeDb({ replay = null } = {}) {
    const created = [];
    const db = schemaCheckedPrisma({
        businessTaxPreset: { findFirst: async () => null },
        user: { findUnique: async () => ({ id: 7, username: 'customer' }) },
        businessInvoice: {
            findUnique: async ({ where }) => (where.idempotencyKey ? replay : null),
            create: async ({ data }) => {
                const row = {
                    id: 'inv-1',
                    ...data,
                    lineItems: data.lineItems.create,
                    taxLines: data.taxLines.create,
                };
                created.push(row);
                return row;
            },
        },
    });
    return { db, created };
}

async function post(db, body, headers = {}) {
    let status = 200; let json;
    const req = {
        app: { get: () => db },
        user: { id: 1 },
        body,
        get: (name) => headers[name],
    };
    const res = { status(c) { status = c; return this; }, json(b) { json = b; return this; } };
    await controller.createInvoice(req, res);
    // What the client actually receives: Decimals become strings on the wire.
    return { status, body: JSON.parse(JSON.stringify(json)) };
}

describe('POST /api/business/invoices — currency', () => {
    test('a GHS invoice is stored and returned as GHS, with its money in the cedi columns', async () => {
        const { db, created } = makeDb();
        const out = await post(db, { customerId: 7, lineItems: LINES, taxLines: [], currency: 'GHS' });

        expect(out.status).toBe(201);
        expect(created).toHaveLength(1);
        const row = created[0];
        expect(row.currency).toBe('GHS');
        expect(new Prisma.Decimal(row.billTotalGhs).toFixed(2)).toBe('130.00');
        expect(new Prisma.Decimal(row.subtotalGhs).toFixed(2)).toBe('130.00');
        // No USDC amount is invented for a cedi bill.
        expect(new Prisma.Decimal(row.billTotalUsdc).toFixed(2)).toBe('0.00');
        expect(new Prisma.Decimal(row.lineItems[0].unitPriceGhs).toFixed(2)).toBe('65.00');

        expect(out.body.invoice.currency).toBe('GHS');
        expect(Number(out.body.invoice.billTotalGhs)).toBe(130);
        expect(Number(out.body.invoice.billTotalUsdc)).toBe(0);
    });

    test('lower-case and padded "ghs" is the cedi bill too', async () => {
        const { db, created } = makeDb();
        const out = await post(db, { customerId: 7, lineItems: LINES, taxLines: [], currency: ' ghs ' });
        expect(out.status).toBe(201);
        expect(created[0].currency).toBe('GHS');
    });

    test('USDC is kept as the USDC bill', async () => {
        const { db, created } = makeDb();
        const out = await post(db, { customerId: 7, lineItems: LINES, taxLines: [], currency: 'USDC' });
        expect(out.status).toBe(201);
        expect(created[0].currency).toBe('USDC');
        expect(new Prisma.Decimal(created[0].billTotalUsdc).toFixed(2)).toBe('130.00');
        expect(created[0].billTotalGhs).toBeUndefined();
    });

    test('no currency keeps the bill exactly as before (untagged USDC)', async () => {
        const { db, created } = makeDb();
        const out = await post(db, { customerId: 7, lineItems: LINES, taxLines: [] });
        expect(out.status).toBe(201);
        expect(created[0].currency).toBeNull();
        expect(new Prisma.Decimal(created[0].billTotalUsdc).toFixed(2)).toBe('130.00');
    });

    test.each([['EUR'], ['cedi'], [42], [{ code: 'GHS' }]])('currency %p is refused with 400 and nothing is saved', async (currency) => {
        const { db, created } = makeDb();
        const out = await post(db, { customerId: 7, lineItems: LINES, taxLines: [], currency });
        expect(out.status).toBe(400);
        expect(out.body).toEqual({ success: false, message: 'currency must be GHS or USDC.' });
        expect(created).toHaveLength(0);
    });

    test('a key already used for a USDC bill is refused for the same lines in GHS', async () => {
        const usdcBill = {
            id: 'inv-old', businessProfileId: 'bp-1', customerId: 7, locationId: null, tableId: null,
            currency: null, businessNote: null,
            lineItems: [{ description: 'Jollof and chicken', quantity: 2, unitPrice: '65.00' }],
            taxLines: [],
        };
        const { db, created } = makeDb({ replay: usdcBill });
        const out = await post(db, { customerId: 7, lineItems: LINES, taxLines: [], currency: 'GHS', idempotencyKey: 'k-1' });
        expect(out.status).toBe(409);
        expect(out.body.message).toContain('currency');
        expect(created).toHaveLength(0);
    });

    test('replaying a GHS bill with the same key and currency returns it unchanged', async () => {
        const ghsBill = {
            id: 'inv-old', businessProfileId: 'bp-1', customerId: 7, locationId: null, tableId: null,
            currency: 'GHS', businessNote: null, billTotalGhs: '130.00',
            lineItems: [{ description: 'Jollof and chicken', quantity: 2, unitPrice: '65.00', unitPriceGhs: '65.00' }],
            taxLines: [],
        };
        const { db, created } = makeDb({ replay: ghsBill });
        const out = await post(db, { customerId: 7, lineItems: LINES, taxLines: [], currency: 'GHS', idempotencyKey: 'k-1' });
        expect(out.status).toBe(200);
        expect(out.body.replayed).toBe(true);
        expect(out.body.invoice.currency).toBe('GHS');
        expect(created).toHaveLength(0);
    });
});
