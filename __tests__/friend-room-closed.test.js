/** Ending a friendship takes both people out of the live room of their chat. */
const http = require('http');
const WebSocket = require('ws');
const { Server } = require('socket.io');
const { removeFriend } = require('../controllers/friendController');

const answer = () => { const res = { status(c) { res.code = c; return res; }, json(b) { res.body = b; return res; } }; return res; };

test('a message to the room reaches neither of them afterwards', async () => {
    const server = http.createServer();
    const io = new Server(server);
    const heard = [];
    const joined = new Promise((resolve) => {
        let n = 0;
        io.on('connection', (s) => { s.join(['friend_chat_f1', 'friend_chat_f2']); if (++n === 2) resolve(); });
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    // Speaks the Engine.IO protocol directly: there is no client package here.
    const clients = [0, 1].map(() => {
        const ws = new WebSocket(`ws://127.0.0.1:${server.address().port}/socket.io/?EIO=4&transport=websocket`);
        ws.on('message', (raw) => {
            const text = raw.toString();
            if (text.startsWith('0{')) ws.send('40');
            if (text.startsWith('42')) heard.push(JSON.parse(text.slice(2))[0]);
        });
        return ws;
    });
    try {
        await joined;
        const prisma = { friendship: {
            findUnique: async () => ({ id: 'f1', requesterId: 1, addresseeId: 2, status: 'ACCEPTED' }),
            delete: async () => ({}),
        }, storyCloseFriend: { deleteMany: async () => ({ count: 0 }) }, $transaction: (steps) => Promise.all(steps) };
        const res = answer();
        await removeFriend({ params: { id: 'f1' }, user: { id: 1 }, app: { get: (k) => ({ prisma, socketio: io }[k]) } }, res);
        expect(res.code).toBe(200);

        io.to('friend_chat_f1').emit('ended');
        io.to('friend_chat_f2').emit('other');
        await new Promise((r) => setTimeout(r, 200));
        expect(heard).toEqual(['other', 'other']);
    } finally {
        clients.forEach((c) => c.terminate());
        await new Promise((r) => io.close(r));
    }
});
