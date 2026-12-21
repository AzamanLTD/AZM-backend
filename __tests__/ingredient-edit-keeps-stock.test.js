// =============================================================================
// Editing an ingredient never overwrites its stock.
//
// PATCH /api/business-os/restaurant/inventory/:id wrote a `currentStock`
// total from the edit form as given. An edit saved after a restock (the
// form still showing the old total) put the old total back: the restock's
// stock was gone while its supply-ledger entry stayed. Stock now changes
// only through a restock or an adjustment (`adjustment`, applied atomically);
// a total that would change the stock is refused 409 with nothing changed,
// and the total the item already holds (sent back with the other fields) is
// accepted and changes nothing.
// =============================================================================

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const express = require('express');
const jwt = require('jsonwebtoken');
const request = require('supertest');

const OWNER = 600;
const BIZ = 'biz-kitchen';

function app(stock) {
    const item = { id: 'rice', businessProfileId: BIZ, name: 'Rice', unit: 'kg', currentStock: stock, minimumStock: 5, costPerUnit: 12.5 };
    const business = { id: BIZ, userId: OWNER, createdAt: new Date('2026-01-01') };
    const prisma = {
        user: { findUnique: jest.fn(async () => ({ tokenVersion: 0, banStatus: 'ACTIVE', banUntil: null, isDeleted: false })) },
        businessProfile: {
            findFirst: jest.fn(async ({ where = {} } = {}) => ((where.id === undefined || where.id === BIZ) && (where.userId === undefined || where.userId === OWNER) ? business : null)),
            findUnique: jest.fn(async () => business),
        },
        businessEmployee: { findFirst: jest.fn(async () => null), findUnique: jest.fn(async () => null) },
        inventoryItem: {
            findFirst: jest.fn(async () => ({ ...item })),
            findUnique: jest.fn(async () => ({ ...item })),
            update: jest.fn(async ({ data }) => { Object.assign(item, data); return { ...item }; }),
        },
        $executeRaw: jest.fn(async (strings, ...values) => { item.currentStock = Math.max(0, item.currentStock + values[0]); return 1; }),
    };
    const a = express();
    a.set('prisma', prisma);
    a.use(express.json());
    a.use('/api/business-os', require('../routes/businessOSRoutes'));
    return { a, item, prisma };
}

const auth = `Bearer ${jwt.sign({ id: OWNER, tokenVersion: 0 }, process.env.JWT_SECRET)}`;
const edit = (a, body) => request(a).patch('/api/business-os/restaurant/inventory/rice').set('Authorization', auth).send(body);

describe('PATCH /api/business-os/restaurant/inventory/:id', () => {
    test('an edit form saved after a restock does not put the old total back', async () => {
        // The form was loaded at 10 kg; a restock of 5 kg has since landed.
        const { a, item, prisma } = app(15);
        const res = await edit(a, { currentStock: 10, minimumStock: 8, costPerUnit: 12.5 });
        expect(res.status).toBe(409);
        expect(res.body.code).toBe('STOCK_CHANGE_NEEDS_ADJUSTMENT');
        expect(res.body.currentStock).toBe(15);
        expect(item.currentStock).toBe(15);
        expect(item.minimumStock).toBe(5);
        expect(prisma.inventoryItem.update).not.toHaveBeenCalled();
    });

    test('an edit that sends back the total the item holds changes the other fields only', async () => {
        const { a, item, prisma } = app(15);
        const res = await edit(a, { currentStock: '15', minimumStock: 8, supplier: 'Makola' });
        expect(res.status).toBe(200);
        expect(prisma.inventoryItem.update.mock.calls[0][0].data).toEqual({ minimumStock: 8, supplier: 'Makola' });
        expect(item.currentStock).toBe(15);
    });

    test('marking an item out of stock is an adjustment, applied to the stock as it is now', async () => {
        const { a, item } = app(15);
        expect((await edit(a, { currentStock: 0 })).status).toBe(409);
        expect((await edit(a, { adjustment: -15 })).status).toBe(200);
        expect(item.currentStock).toBe(0);
    });
});
