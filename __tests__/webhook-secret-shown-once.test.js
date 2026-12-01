// =============================================================================
// A webhook's signing secret is sent only when it is made.
//
// GET /api/webhooks and PUT /api/webhooks/:id sent every endpoint's secret
// each time. Now the secret is in the answers to creating an endpoint and to
// rotating its secret, and nowhere else.
// =============================================================================

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const ctrl = require('../controllers/webhookController');

const ROW = { id: 'wh-1', businessProfileId: 'biz', url: 'https://hooks.example/x', events: ['order.created'], secret: 's3cr3t-signing-key', isActive: true };

// As Prisma does: `omit` drops the named columns from the row.
const answer = (row, args = {}) => {
    const out = { ...row };
    for (const [k, v] of Object.entries(args.omit || {})) if (v) delete out[k];
    if (args.include && args.include.deliveries) out.deliveries = [];
    return out;
};

function prismaStub() {
    return {
        businessProfile: { findFirst: jest.fn(async () => ({ id: 'biz', bizId: 'BIZ-1', businessName: 'Volta' })) },
        businessWebhook: {
            findMany: jest.fn(async (args) => [answer(ROW, args)]),
            findUnique: jest.fn(async () => ({ ...ROW })),
            update: jest.fn(async (args) => answer({ ...ROW, ...args.data }, args)),
            create: jest.fn(async (args) => answer({ ...ROW, ...args.data }, args)),
        },
    };
}

const call = async (handler, { params = {}, body = {} } = {}) => {
    const prisma = prismaStub();
    let status = 200; let json = null;
    await handler({ app: { get: () => prisma }, user: { id: 1 }, params, body }, {
        status(c) { status = c; return this; },
        json(b) { json = b; return this; },
    });
    return { status, json };
};

describe('webhook signing secret', () => {
    test('the list does not carry it', async () => {
        const out = await call(ctrl.listEndpoints);
        expect(out.json.success).toBe(true);
        expect(JSON.stringify(out.json)).not.toMatch(/secret|s3cr3t/);
    });

    test('an update does not carry it', async () => {
        const out = await call(ctrl.updateEndpoint, { params: { id: 'wh-1' }, body: { isActive: false } });
        expect(out.json.success).toBe(true);
        expect(out.json.data.isActive).toBe(false);
        expect(JSON.stringify(out.json)).not.toMatch(/secret|s3cr3t/);
    });

    test('delivery logs are read only by the endpoint\'s owner', async () => {
        const run = async (ownsIt) => {
            const prisma = prismaStub();
            prisma.businessWebhook.findFirst = jest.fn(async ({ where }) => (ownsIt && where.businessProfileId === 'biz' ? { id: where.id } : null));
            prisma.webhookDelivery = { findMany: jest.fn(async () => [{ id: 'd1', payload: { data: { customerId: 40 } } }]) };
            let status = 200; let json = null;
            await ctrl.getDeliveries({ app: { get: () => prisma }, user: { id: 9 }, params: { webhookId: 'wh-1' }, query: {} }, {
                status(c) { status = c; return this; },
                json(b) { json = b; return this; },
            });
            return { status, json, prisma };
        };
        const stranger = await run(false);
        expect(stranger.status).toBe(404);
        expect(stranger.prisma.webhookDelivery.findMany).not.toHaveBeenCalled();
        const owner = await run(true);
        expect(owner.status).toBe(200);
        expect(owner.json.data).toHaveLength(1);
    });

    test('creating an endpoint and rotating its secret still show the new secret', async () => {
        const created = await call(ctrl.createEndpoint, { body: { url: 'https://hooks.example/y', events: ['order.created'] } });
        expect(created.json.data.secret).toMatch(/^[0-9a-f]{64}$/);
        const rotated = await call(ctrl.rotateSecret, { params: { id: 'wh-1' } });
        expect(rotated.json.data.secret).toMatch(/^[0-9a-f]{64}$/);
    });
});
