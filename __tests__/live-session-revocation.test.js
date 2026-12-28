jest.mock('../src/config/logger', () => ({ warn: jest.fn(), error: jest.fn(), info: jest.fn() }));
jest.mock('../services/notificationService', () => class { async sendNotification() {} });
jest.mock('../services/pushTokens', () => ({ moveSession: jest.fn(), dropEndedPhone: jest.fn() }));
jest.mock('../services/authTokenService', () => ({ signAccessToken: () => 'replacement' }));
jest.mock('bcryptjs', () => ({ compare: async () => true, genSalt: jest.fn(), hash: async () => 'hash' }));

jest.mock('../utils/audit', () => ({ audit: jest.fn(), auditAct: jest.fn(), reasonOf: jest.fn() }));
const { banUser, changeUserRole } = require('../controllers/adminController');
const { changePassword } = require('../controllers/securityController');
const { closeConnections, closeAllConnections } = require('../services/sessionHandle');
const logger = require('../src/config/logger');

function setup() {
    const sockets = ['here', 'other', null].map(sid => ({ data: { sid }, disconnect: jest.fn() }));
    const room = { fetchSockets: jest.fn(async () => sockets), disconnectSockets: jest.fn() };
    const socketio = { in: jest.fn(() => room) };
    const wsBridge = { closeUser: jest.fn() };
    const prisma = {
        user: { findUnique: async () => ({ password: 'hash' }), update: jest.fn() },
        refreshToken: { updateMany: jest.fn(), create: jest.fn() },
        $transaction: jest.fn(async () => [{ id: 17 }]),
    };
    const app = { get: key => ({ socketio, wsBridge, prisma })[key] };
    const req = { app, user: { id: 17, sid: 'here' }, headers: {}, body: { currentPassword: 'previous', newPassword: 'new-password' } };
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    return { app, req, res, prisma, sockets, room, socketio, wsBridge };
}

test.each(['here', null])('password change keeps only an identified current device (%s)', async sid => {
    const { req, res, sockets, socketio, wsBridge } = setup();
    req.user.sid = sid;
    await changePassword(req, res);
    expect(res.status).toHaveBeenCalledWith(200);
    expect(socketio.in).toHaveBeenCalledWith('user_17');
    const [id, ends] = wsBridge.closeUser.mock.calls[0];
    expect(id).toBe(17);
    for (const socket of sockets) {
        const close = !sid || socket.data.sid !== sid;
        expect(socket.disconnect).toHaveBeenCalledTimes(close ? 1 : 0);
        expect(ends(socket.data.sid)).toBe(close);
    }
});

test('a rolled back change leaves connections intact', async () => {
    const { req, res, prisma, socketio, wsBridge } = setup();
    prisma.$transaction.mockRejectedValue(new Error('rollback'));
    await changePassword(req, res);
    expect(res.status).toHaveBeenCalledWith(500);
    expect(socketio.in).not.toHaveBeenCalled();
    expect(wsBridge.closeUser).not.toHaveBeenCalled();
});

test('a failed Socket.IO lookup does not skip the raw bridge', async () => {
    const { app, room, wsBridge } = setup();
    room.fetchSockets.mockRejectedValue(new Error('offline'));
    const ends = sid => sid !== 'here';
    await closeConnections(app, 17, ends, logger);
    expect(wsBridge.closeUser).toHaveBeenCalledWith(17, ends);
});

test('full revocation closes both transports including older connections', async () => {
    const { app, room, wsBridge } = setup();
    await closeAllConnections(app, 17, logger);
    expect(room.disconnectSockets).toHaveBeenCalledWith(true);
    expect(wsBridge.closeUser.mock.calls[0][1](null)).toBe(true);
});

test.each(['BAN_24H', 'UNBAN', 'VENDOR', 'USER', 'RETIRE_VENDOR'])('only committed restrictions and changed roles disconnect the target (%s)', async action => {
    const { req, res, prisma, room, socketio, wsBridge } = setup();
    const demoting = action === 'RETIRE_VENDOR';
    const role = demoting || ['VENDOR', 'USER'].includes(action);
    const changed = action === 'BAN_24H' || demoting;
    req.params = { id: '41' };
    req.effectiveAdminRole = 'SUPER_ADMIN';
    req.body = role ? { role: demoting ? 'USER' : action } : { action };
    prisma.user.findUnique = async () => ({ id: 41, role: demoting ? 'VENDOR' : 'USER', username: 'tester' });
    prisma.$transaction.mockImplementation(fn => fn(prisma));
    socketio.to = () => ({ emit: jest.fn() });
    const get = req.app.get;
    req.app.get = key => key === 'notificationService' ? {
        sendNotification: async () => { throw new Error('offline'); },
    } : get(key);
    await (role ? changeUserRole : banUser)(req, res);
    expect(res.status).toHaveBeenCalledWith(action === 'VENDOR' ? 400 : 200);
    if (action === 'VENDOR') {
        expect(prisma.$transaction).not.toHaveBeenCalled();
        expect(prisma.user.update).not.toHaveBeenCalled();
    }
    expect(room.disconnectSockets).toHaveBeenCalledTimes(changed ? 1 : 0);
    expect(wsBridge.closeUser).toHaveBeenCalledTimes(changed ? 1 : 0);
    if (changed) {
        expect(socketio.in).toHaveBeenCalledWith('user_41');
        expect(wsBridge.closeUser).toHaveBeenCalledWith(41, expect.any(Function));
    }
});

test.each(['changed', 'same', 'removed', 'rollback'])('admin job %s closes connections only after a committed change', async outcome => {
    const { req, res, prisma, room, socketio, wsBridge } = setup();
    const { ASSIGNABLE_ROLES, assignAdminRole, deprovisionAdmin } = require('../controllers/adminRoleAdminController');
    const role = ASSIGNABLE_ROLES.find(value => value !== 'SUPER_ADMIN');
    req.body = { role };
    req.params = { id: '41' };
    prisma.$transaction.mockImplementation(async () => {
        expect(room.disconnectSockets).not.toHaveBeenCalled();
        if (outcome === 'rollback') throw new Error('rollback');
        return {
            target: { id: 41 }, previousEffectiveRole: outcome === 'same' ? role : 'SUPER_ADMIN',
            effectiveRoleAfter: role, assignment: { role }, updated: { role: 'USER', tokenVersion: 3 },
        };
    });
    await (outcome === 'removed' ? deprovisionAdmin : assignAdminRole)(req, res);
    expect(prisma.$transaction).toHaveBeenCalled();
    const changed = ['changed', 'removed'].includes(outcome);
    expect(room.disconnectSockets).toHaveBeenCalledTimes(changed ? 1 : 0);
    expect(wsBridge.closeUser).toHaveBeenCalledTimes(changed ? 1 : 0);
    if (changed) expect(socketio.in).toHaveBeenCalledWith('user_41');
});
