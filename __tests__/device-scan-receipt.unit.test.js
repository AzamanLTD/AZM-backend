jest.mock('../src/config/logger', () => ({ error: jest.fn() }));
const controller = require('../controllers/devicePairingController');
const { relayScan } = require('../services/devicePairingService');

const receipt = { received: true, pairingId: 'pair' };
const now = new Date('2027-01-01T12:00:00Z');
function fixture() {
    const socket = { timeout: jest.fn().mockReturnThis(), emit: jest.fn() };
    const io = { to: jest.fn(() => socket) };
    const prisma = {
        devicePairing: {
            findUnique: jest.fn().mockResolvedValue({
                id: 'pair', businessProfileId: 12, staffUserId: 9, createdById: 7,
                status: 'PAIRED', endsAt: null,
            }),
            updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
        user: { findMany: jest.fn().mockResolvedValue([]) },
    };
    const send = (overrides) => relayScan(prisma, {
        userId: 9, id: 'pair', kind: 'barcode', value: ' ITEM ', requireReceipt: true, now, io, ...overrides,
    });
    return { prisma, socket, io, send };
}

describe('paired scan receipt', () => {
    test('a matching page can confirm even if another socket times out', async () => {
        const { send, io, socket } = fixture();
        socket.emit.mockImplementation((_, scan, ack) => ack(new Error('timeout'), [null, receipt]));
        await expect(send()).resolves.toEqual({ delivered: true, receivedByPortal: true, at: now.toISOString() });
        expect(io.to).toHaveBeenCalledWith('user_7');
        expect(socket.timeout).toHaveBeenCalledWith(2000);
        expect(socket.emit).toHaveBeenCalledWith('device_scan', expect.objectContaining({
            pairingId: 'pair', businessProfileId: 12, value: 'ITEM', kind: 'BARCODE',
        }), expect.any(Function));
    });

    test.each([
        [[]], [[null, { received: false, pairingId: 'pair' }]],
        [[{ received: true, pairingId: 'another' }]], [[{ received: 'true', pairingId: 'pair' }]],
        [undefined],
    ])('ignores missing or mismatched replies %j', async (replies) => {
        const { send, socket } = fixture();
        socket.emit.mockImplementation((_, scan, ack) => ack(null, replies));
        await expect(send()).rejects.toMatchObject({ code: 'SCAN_UNCONFIRMED', statusCode: 409 });
        expect(socket.emit).toHaveBeenCalledTimes(1);
    });

    test('a missing or failed transport never produces a receipt', async () => {
        const { send, socket } = fixture();
        socket.emit.mockImplementation(() => { throw new Error('disconnected'); });
        await expect(send({ io: null })).rejects.toMatchObject({ code: 'SCAN_UNCONFIRMED' });
        await expect(send()).rejects.toMatchObject({ code: 'SCAN_UNCONFIRMED' });
    });

    test('a silent adapter cannot leave the phone waiting or replay a scan', async () => {
        jest.useFakeTimers();
        try {
            const { send, socket } = fixture();
            const result = expect(send()).rejects.toMatchObject({ code: 'SCAN_UNCONFIRMED' });
            await jest.advanceTimersByTimeAsync(2500);
            await result;
            expect(socket.emit).toHaveBeenCalledTimes(1);
        } finally {
            jest.useRealTimers();
        }
    });

    test('concurrent revocation stops the event before broadcast', async () => {
        const { send, prisma, socket } = fixture();
        prisma.devicePairing.updateMany.mockResolvedValue({ count: 0 });
        await expect(send()).rejects.toMatchObject({ code: 'PAIRING_ENDED' });
        expect(prisma.devicePairing.updateMany).toHaveBeenCalledWith({
            where: {
                id: 'pair', status: 'PAIRED', staffUserId: 9, createdById: 7, businessProfileId: 12,
                OR: [{ endsAt: null }, { endsAt: { gt: now } }],
            },
            data: { lastScanAt: now, scanCount: { increment: 1 } },
        });
        expect(socket.emit).not.toHaveBeenCalled();
    });

    test('the controller requests a receipt only for explicitly opted-in phones', async () => {
        const { io, prisma, socket } = fixture();
        const req = {
            app: { get: () => io }, prisma, user: { id: 9 }, params: { id: 'pair' },
            body: { kind: 'QR', value: 'sample', requireReceipt: true },
        };
        const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
        socket.emit.mockImplementation((_, scan, ack) => ack?.(null, []));
        await controller.scan(req, res);
        expect(res.status).toHaveBeenCalledWith(409);
        expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: false, code: 'SCAN_UNCONFIRMED' }));
        delete req.body.requireReceipt;
        await controller.scan(req, res);
        expect(res.json).toHaveBeenLastCalledWith({ success: true, delivered: true, at: expect.any(String) });
        expect(socket.timeout).toHaveBeenCalledTimes(1);
    });
});
