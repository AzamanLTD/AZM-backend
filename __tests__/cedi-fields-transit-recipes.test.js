// =============================================================================
// Cedi fields the business portal reads: parcel price, maintenance cost and
// the dish price on the recipes list.
//
//   POST/PATCH /transit/cargo         priceGhs is written as typed (exact 2dp)
//   GET        /transit/cargo         the parcel carries priceGhs (null on an old parcel)
//   POST/PATCH /transit/fleet/maintenance   costGhs is written as typed
//   GET        /restaurant/recipes    each dish carries priceGhs from the confirmed
//                                     cedi price, or null: never converted from USDC
//
// Real router, real protect and requirePermission; Prisma is stubbed. A stub
// accepts any column name, so every written field is also checked against the
// Prisma schema (a column the model lacks fails here, not in production).
// No test reads the clock for a date or weekday it depends on.
// =============================================================================

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-only-secret-for-cedi-fields';
process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || 'ab'.repeat(32); // a parcel's code is sealed
jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const { Prisma } = require('@prisma/client');

const OWNER = 1;
const BIZ = { id: 'biz-A', userId: OWNER };

const modelFields = (name) => new Set(
    Prisma.dmmf.datamodel.models.find((m) => m.name === name).fields.map((f) => f.name),
);
const expectColumnsExist = (model, data) => {
    const fields = modelFields(model);
    for (const key of Object.keys(data)) expect(fields.has(key)).toBe(true);
};

function buildPrisma(extra = {}) {
    return {
        user: { findUnique: jest.fn(async ({ where }) => ({ id: where.id, tokenVersion: 0, banStatus: 'ACTIVE', isDeleted: false })) },
        businessProfile: {
            findFirst: jest.fn(async ({ where }) => {
                if (where.userId !== undefined) return where.userId === OWNER ? BIZ : null;
                return where.id === BIZ.id ? BIZ : null;
            }),
            findUnique: jest.fn(async () => BIZ),
        },
        businessEmployee: { findFirst: jest.fn(async () => null), findUnique: jest.fn(async () => null) },
        ...extra,
    };
}

const app = (prisma) => {
    const a = express();
    a.set('prisma', prisma);
    a.use(express.json());
    a.use('/api/business-os', require('../routes/businessOSRoutes'));
    return a;
};
const token = (id) => jwt.sign({ id, tokenVersion: 0 }, process.env.JWT_SECRET);
const call = (prisma, method, path) => request(app(prisma))[method](`/api/business-os${path}`).set('Authorization', `Bearer ${token(OWNER)}`);

describe('parcel price in cedis', () => {
    const cargoPrisma = ({ tripStatus = 'SCHEDULED', suspended = false } = {}) => {
        const created = [];
        const parcel = {
            id: 'p-1', businessProfileId: BIZ.id, transitTripId: 'trip-1', status: 'PENDING',
            priceGhs: new Prisma.Decimal('10.00'), updatedAt: new Date('2026-01-01T00:00:00Z'), events: [],
        };
        const tx = {
            $queryRaw: jest.fn(async (parts, first, second) => {
                const query = parts.join('?');
                if (query.includes('FROM "User"')) return [];
                if (query.includes('FROM "TransitTrip"')) {
                    return first === parcel.transitTripId && second === BIZ.id ? [{ status: tripStatus }] : [];
                }
                if (query.includes('FROM "BusinessProfile"') && first === BIZ.id) {
                    return [{ ...BIZ, category: 'LOGISTICS', businessMeta: null, isSuspended: suspended }];
                }
                throw new Error('Unexpected parcel query');
            }),
            $queryRawUnsafe: jest.fn(async (_, id, businessId) =>
                id === parcel.id && businessId === BIZ.id ? [{ id }] : []),
            cargoParcel: {
                create: jest.fn(async ({ data }) => { created.push(data); return { id: 'p-1', ...data }; }),
                findFirst: jest.fn(async ({ where }) =>
                    where.id === parcel.id && where.businessProfileId === BIZ.id ? { ...parcel } : null),
                update: jest.fn(async ({ where, data }) => {
                    if (where.id !== parcel.id) throw new Error('Unexpected parcel');
                    Object.assign(parcel, data);
                    return { ...parcel };
                }),
            },
            cargoParcelEvent: { create: jest.fn(async ({ data }) => data) },
        };
        const prisma = buildPrisma({
            $transaction: jest.fn(async work => work(tx)),
            cargoParcel: {
                findMany: jest.fn(async () => [
                    { id: 'p-new', priceGhs: '45.50', priceUsdc: null },
                    { id: 'p-old', priceGhs: null, priceUsdc: '3.00' },
                ]),
            },
        });
        return { prisma, tx, created };
    };
    const body = { transitTripId: 'trip-1', senderName: 'A', receiverName: 'B', receiverPhone: '024', description: 'Box', weightKg: '3' };

    test('create stores the cedi price as typed and no USDC figure', async () => {
        const { prisma, created } = cargoPrisma();
        const res = await call(prisma, 'post', '/transit/cargo').send({ ...body, priceGhs: '45.5' });
        expect(res.status).toBe(200);
        expect(prisma.$transaction).toHaveBeenCalledTimes(1);
        expect(created).toHaveLength(1);
        expect(String(created[0].priceGhs)).toBe('45.5');
        expect(created[0].priceUsdc).toBeNull();
        expectColumnsExist('CargoParcel', created[0]);
    });

    test('create still accepts the legacy USDC price alone', async () => {
        const { prisma, created } = cargoPrisma();
        const res = await call(prisma, 'post', '/transit/cargo').send({ ...body, priceUsdc: '3' });
        expect(res.status).toBe(200);
        expect(created[0].priceGhs).toBeNull();
        expect(created[0].priceUsdc).toBe(3);
    });

    test.each([['-1'], ['12.345'], ['abc'], ['1e3']])('create refuses the cedi price %p', async (bad) => {
        const { prisma, tx } = cargoPrisma();
        const res = await call(prisma, 'post', '/transit/cargo').send({ ...body, priceGhs: bad });
        expect(res.status).toBe(400);
        expect(res.body.code).toBe('CEDI_AMOUNT_INVALID');
        expect(tx.cargoParcel.create).not.toHaveBeenCalled();
    });

    test('create with no price at all is refused rather than stored as 0', async () => {
        const { prisma, tx } = cargoPrisma();
        const res = await call(prisma, 'post', '/transit/cargo').send(body);
        expect(res.status).toBe(400);
        expect(tx.cargoParcel.create).not.toHaveBeenCalled();
    });

    test.each([
        [{ tripStatus: 'DEPARTED' }, 409, 'TRIP_CLOSED'],
        [{ suspended: true }, 403, 'CARGO_ACCESS_CHANGED'],
    ])('intake checks the locked trip and operator before storing a price %o', async (options, status, code) => {
        const { prisma, tx } = cargoPrisma(options);
        const res = await call(prisma, 'post', '/transit/cargo').send({ ...body, priceGhs: '45.50' });
        expect(res.status).toBe(status);
        expect(res.body.code).toBe(code);
        expect(tx.cargoParcel.create).not.toHaveBeenCalled();
        expect(tx.cargoParcelEvent.create).not.toHaveBeenCalled();
    });

    test('the list carries priceGhs, null on an old parcel', async () => {
        const { prisma } = cargoPrisma();
        const res = await call(prisma, 'get', '/transit/cargo');
        expect(res.status).toBe(200);
        expect(res.body.parcels.map((p) => p.priceGhs)).toEqual(['45.50', null]);
    });

    test('PATCH sets the cedi price inside the business only', async () => {
        const { prisma, tx } = cargoPrisma();
        const res = await call(prisma, 'patch', '/transit/cargo/p-1').send({ priceGhs: 12 });
        expect(res.status).toBe(200);
        expect(res.body.parcel.priceGhs).toBe('12.00');
        expect(prisma.$transaction).toHaveBeenCalledTimes(1);
        expect(tx.$queryRawUnsafe).toHaveBeenCalledWith(expect.stringContaining('FOR UPDATE'), 'p-1', BIZ.id);
        expect(tx.cargoParcel.findFirst.mock.calls[0][0].where).toEqual({ id: 'p-1', businessProfileId: BIZ.id });
        const arg = tx.cargoParcel.update.mock.calls[0][0];
        expect(arg.where).toEqual({ id: 'p-1' });
        expect(String(arg.data.priceGhs)).toBe('12');
        expectColumnsExist('CargoParcel', arg.data);
        const event = tx.cargoParcelEvent.create.mock.calls[0][0].data;
        expect(event).toMatchObject({ parcelId: 'p-1', actorId: OWNER, step: 'PRICE_CHANGED',
            note: 'GHS 10.00 to GHS 12.00', at: arg.data.updatedAt });
        expectColumnsExist('CargoParcelEvent', event);

        const retry = await call(prisma, 'patch', '/transit/cargo/p-1').send({ priceGhs: '12.00' });
        expect(retry.status).toBe(200);
        expect(tx.cargoParcel.update).toHaveBeenCalledTimes(1);
        expect(tx.cargoParcelEvent.create).toHaveBeenCalledTimes(1);
    });

    test('PATCH on another business parcel is a 404', async () => {
        const { prisma, tx } = cargoPrisma();
        const res = await call(prisma, 'patch', '/transit/cargo/p-x').send({ priceGhs: '5' });
        expect(res.status).toBe(404);
        expect(tx.cargoParcel.findFirst).toHaveBeenCalledWith({ where: { id: 'p-x', businessProfileId: BIZ.id } });
        expect(tx.cargoParcel.update).not.toHaveBeenCalled();
        expect(tx.cargoParcelEvent.create).not.toHaveBeenCalled();
    });

    test('PATCH cannot change a price after the operator was suspended', async () => {
        const { prisma, tx } = cargoPrisma({ suspended: true });
        const res = await call(prisma, 'patch', '/transit/cargo/p-1').send({ priceGhs: '5' });
        expect(res.status).toBe(403);
        expect(res.body.code).toBe('CARGO_ACCESS_CHANGED');
        expect(tx.cargoParcel.update).not.toHaveBeenCalled();
        expect(tx.cargoParcelEvent.create).not.toHaveBeenCalled();
    });

    test('PATCH cannot overwrite a price from a stale waybill review', async () => {
        const { prisma, tx } = cargoPrisma();
        const res = await call(prisma, 'patch', '/transit/cargo/p-1').send({
            priceGhs: '5', expectedTripId: 'trip-1', expectedUpdatedAt: '2025-12-31T23:59:59.000Z',
        });
        expect(res.status).toBe(409);
        expect(res.body.code).toBe('PARCEL_CHANGED');
        expect(tx.cargoParcel.update).not.toHaveBeenCalled();
        expect(tx.cargoParcelEvent.create).not.toHaveBeenCalled();
    });

    test('PATCH without a price is refused', async () => {
        const { prisma, tx } = cargoPrisma();
        const res = await call(prisma, 'patch', '/transit/cargo/p-1').send({});
        expect(res.status).toBe(400);
        expect(tx.cargoParcel.update).not.toHaveBeenCalled();
    });
});

describe('maintenance cost in cedis', () => {
    const maintPrisma = () => buildPrisma({
        transitVehicle: { findFirst: jest.fn(async () => ({ id: 'v-1' })) },
        vehicleMaintenance: {
            create: jest.fn(async ({ data }) => ({ id: 'm-1', ...data })),
            findFirst: jest.fn(async () => ({ id: 'm-1' })),
            update: jest.fn(async ({ data }) => ({ id: 'm-1', ...data })),
        },
    });
    const create = { vehicleId: 'v-1', type: 'SCHEDULED', scheduledDate: '2030-01-15T00:00:00.000Z', description: 'Oil change' };

    test('create writes costGhs as typed and leaves it null when not sent', async () => {
        const prisma = maintPrisma();
        const a = await call(prisma, 'post', '/transit/fleet/maintenance').send({ ...create, costGhs: '250.5' });
        expect(a.status).toBe(201);
        const dataA = prisma.vehicleMaintenance.create.mock.calls[0][0].data;
        expect(String(dataA.costGhs)).toBe('250.5');
        expectColumnsExist('VehicleMaintenance', dataA);

        const b = await call(prisma, 'post', '/transit/fleet/maintenance').send(create);
        expect(b.status).toBe(201);
        expect(prisma.vehicleMaintenance.create.mock.calls[1][0].data.costGhs).toBeNull();
    });

    test('create refuses a malformed cedi cost with a 400', async () => {
        const prisma = maintPrisma();
        const res = await call(prisma, 'post', '/transit/fleet/maintenance').send({ ...create, costGhs: '12.999' });
        expect(res.status).toBe(400);
        expect(prisma.vehicleMaintenance.create).not.toHaveBeenCalled();
    });

    test('PATCH sets costGhs, and leaves it alone when not sent', async () => {
        const prisma = maintPrisma();
        const a = await call(prisma, 'patch', '/transit/fleet/maintenance/m-1').send({ status: 'COMPLETED', costGhs: 300 });
        expect(a.status).toBe(200);
        const dataA = prisma.vehicleMaintenance.update.mock.calls[0][0].data;
        expect(String(dataA.costGhs)).toBe('300');
        expectColumnsExist('VehicleMaintenance', dataA);

        await call(prisma, 'patch', '/transit/fleet/maintenance/m-1').send({ status: 'IN_PROGRESS' });
        expect('costGhs' in prisma.vehicleMaintenance.update.mock.calls[1][0].data).toBe(false);
    });
});

describe('dish price on the recipes list', () => {
    const row = (productId, amount) => ({
        businessProductId: productId, amountExact: new Prisma.Decimal(amount),
        confirmedByType: 'BUSINESS', confirmedAt: new Date(0), effectiveFrom: new Date(0),
    });

    test('carries the confirmed cedi price, and null (never a conversion) when there is none', async () => {
        const prisma = buildPrisma({
            businessProduct: {
                findMany: jest.fn(async () => [
                    { id: 'd-1', name: 'Jollof', priceUsdc: '3.00', recipeIngredients: [] },
                    { id: 'd-2', name: 'Kelewele', priceUsdc: '2.00', recipeIngredients: [] },
                ]),
            },
            businessPrice: { findMany: jest.fn(async () => [row('d-1', '45.50')]) },
        });
        const res = await call(prisma, 'get', '/restaurant/recipes');
        expect(res.status).toBe(200);
        const byId = Object.fromEntries(res.body.products.map((p) => [p.id, p]));
        expect(byId['d-1'].priceGhs).toBe('45.50');
        expect(byId['d-2'].priceGhs).toBeNull();
        expect(byId['d-1'].priceUsdc).toBe('3.00');
    });
});

describe('the schema and the installer agree', () => {
    test('CargoParcel has priceGhs, and priceUsdc is optional', () => {
        const fields = Prisma.dmmf.datamodel.models.find((m) => m.name === 'CargoParcel').fields;
        const ghs = fields.find((f) => f.name === 'priceGhs');
        const usdc = fields.find((f) => f.name === 'priceUsdc');
        expect(ghs && ghs.isRequired).toBe(false);
        expect(usdc && usdc.isRequired).toBe(false);
    });

    test('the installer step and the migration make the same change', () => {
        const fs = require('fs');
        const path = require('path');
        const { CARGO_CEDI_DDL } = require('../infra/lib/cargoCediDdl');
        const sql = fs.readFileSync(path.join(__dirname, '../prisma/migrations/20261214120000_cargo_parcel_price_ghs/migration.sql'), 'utf8');
        const ddl = CARGO_CEDI_DDL.join('\n');
        for (const piece of ['ADD COLUMN "priceGhs" DECIMAL(20,2)', 'ALTER COLUMN "priceUsdc" DROP NOT NULL']) {
            expect(ddl).toContain(piece);
            expect(sql).toContain(piece.replace('ADD COLUMN', 'ADD COLUMN IF NOT EXISTS'));
        }
    });
});
