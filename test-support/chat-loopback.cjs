// Local integration fixture only. The temporary database, uploads and all
// identities disappear when this process exits. The real chat routes, sign-in
// check, services and socket handlers run; only the sign-in itself is replaced
// (x-lab-user, or a token from /lab/token for sockets).
//   CHAT_STEP=serve  (default) keep the server up for a client
//   CHAT_STEP=check  run the checks below over HTTP and sockets, then exit
if (require.main !== module || process.env.CHAT_LAB !== '1') {
    throw new Error('Run only as a standalone local chat lab with CHAT_LAB=1');
}
const HOST = '127.0.0.1';
const PORT = 53123;
const DB_PORT = 55489;
const STEP = process.env.CHAT_STEP || 'serve';
const ROUNDS = Number(process.env.CHAT_ROUNDS || 2);
const { randomBytes } = require('node:crypto');
const SECRET = randomBytes(48).toString('hex');
Object.assign(process.env, {
    NODE_ENV: 'test',
    DATABASE_URL: `postgresql://postgres:postgres@${HOST}:${DB_PORT}/postgres?connection_limit=1&max_idle_connection_lifetime=0&sslmode=disable`,
    REDIS_URL: '',
    JWT_SECRET: SECRET,
    // With no storage account the real upload service writes to local disk.
    CLOUDINARY_CLOUD_NAME: '',
    CLOUDINARY_API_KEY: '',
    CLOUDINARY_API_SECRET: '',
    FIREBASE_SERVICE_ACCOUNT: '',
    FIREBASE_SERVICE_ACCOUNT_BASE64: '',
    SENTRY_DSN: '',
    SERVER_BASE_URL: `http://${HOST}:${PORT}`,
    CHECKPOINT_DISABLE: '1',
    PRISMA_HIDE_UPDATE_MESSAGE: '1',
});
delete process.env.CLOUDINARY_URL;

// None of the loaded services may reach a provider or run an installer from
// here: names are not looked up and connections leave for loopback only.
const LOCAL = [HOST, 'localhost', '::1'];
const net = require('node:net');
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function guarded(...args) {
    const first = Array.isArray(args[0]) ? args[0][0] : args[0];
    const host = first && typeof first === 'object' ? first.host : typeof args[1] === 'string' ? args[1] : undefined;
    if (host && !LOCAL.includes(host)) throw new Error('Chat lab refused an outside connection');
    return connect.apply(this, args);
};
const dns = require('node:dns');
const lookup = dns.lookup;
dns.lookup = function guarded(name, ...rest) {
    if (!LOCAL.includes(name)) throw new Error('Chat lab refused an outside name lookup');
    return lookup.call(this, name, ...rest);
};
const Module = require('node:module');
const load = Module._load;
Module._load = function guarded(name, ...rest) {
    if (/infra[\\/]install-|^\.\/install-/.test(name)) throw new Error('Chat lab refused an installer');
    return load.call(this, name, ...rest);
};

const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const root = path.resolve(__dirname, '..');
process.chdir(root);

// The upload code writes under <repo>/uploads. Send those writes to a
// temporary folder, and refuse any other write inside the checkout.
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'azm-chat-uploads-'));
const uploadsRoot = path.join(root, 'uploads');
const inside = (parent, p) => p === parent || p.startsWith(parent + path.sep);
const redirect = (p) => {
    if (typeof p !== 'string') return p;
    const full = path.resolve(p);
    if (inside(uploadsRoot, full)) return path.join(scratch, path.relative(uploadsRoot, full));
    if (inside(root, full)) throw new Error('Chat lab refused a write inside the checkout');
    return p;
};
const existsSync = fs.existsSync;
fs.existsSync = (p) =>
    existsSync(typeof p === 'string' && inside(uploadsRoot, path.resolve(p)) ? redirect(p) : p);
for (const name of ['mkdirSync', 'writeFileSync', 'appendFileSync', 'createWriteStream']) {
    const real = fs[name];
    fs[name] = (p, ...rest) => real.call(fs, redirect(p), ...rest);
}
const renameSync = fs.renameSync;
fs.renameSync = (from, to) => renameSync.call(fs, redirect(from), redirect(to));
process.on('exit', () => fs.rmSync(scratch, { recursive: true, force: true }));
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => process.exit(0));

const req = Module.createRequire(path.join(root, 'package.json'));
const { PGlite } = req('@electric-sql/pglite');
const { PGLiteSocketServer } = require('@electric-sql/pglite-socket');
const { PrismaClient } = req('@prisma/client');
const express = req('express');
const jwt = req('jsonwebtoken');
const { Server } = req('socket.io');
const { execFileSync } = require('node:child_process');

// 1, 2 and 3 talk to each other. 4 is a signed-in stranger. 5 is banned.
const PROFILES = [1, 2, 3, 4, 5];
const [AMA, KOJO, ESI, STRANGER, BANNED] = PROFILES;
const tokenFor = (id) => jwt.sign({ id, username: 'local' + id, tokenVersion: 0 }, SECRET, { expiresIn: '30m' });

async function start() {
    const pg = await PGlite.create();
    const schema = execFileSync(
        process.execPath,
        [
            req.resolve('prisma/build/index.js'),
            'migrate',
            'diff',
            '--from-empty',
            '--to-schema-datamodel',
            'prisma/schema.prisma',
            '--script',
        ],
        { cwd: root, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
    );
    await pg.exec(schema);
    // Use one application connection at a time.
    await new PGLiteSocketServer({ db: pg, port: DB_PORT, host: HOST, maxConnections: 4 }).start();
    const db = new PrismaClient({ datasourceUrl: process.env.DATABASE_URL });
    for (const id of PROFILES) {
        await db.user.create({
            data: {
                id,
                username: 'local' + id,
                email: 'test' + id + '@example.invalid',
                password: 'disabled',
                ...(id === BANNED ? { banStatus: 'BANNED_INDEF' } : {}),
            },
        });
    }

    const app = express();
    const server = require('node:http').createServer(app);
    const io = new Server(server);
    app.set('prisma', db);
    app.set('socketio', io);
    app.use((r, s, next) => {
        const id = Number(r.get('x-lab-user'));
        if (PROFILES.includes(id)) r.headers.authorization = 'Bearer ' + tokenFor(id);
        next();
    });
    app.use(express.json({ limit: '2mb' }));
    app.get('/lab/token', (r, s) => {
        const id = Number(r.get('x-lab-user'));
        return PROFILES.includes(id) ? s.json({ token: tokenFor(id) }) : s.sendStatus(401);
    });
    app.use('/uploads', express.static(scratch));

    // Sockets, wired as server.js wires them.
    const { createSocketAuthMiddleware } = req('./src/sockets/socketAuth');
    const { createSocketServices } = req('./src/sockets/socketServices');
    const { createPushIfOffline, createEmitBalanceUpdate } = req('./src/sockets/helpers');
    const { setupSocketHandlers } = req('./src/sockets/connectionHandler');
    io.use(createSocketAuthMiddleware(SECRET, db));
    const services = createSocketServices(io, db, app);
    app.set('notificationService', services.notificationService);
    const { GroupChatService } = req('./services/groupChatService');
    app.set('groupChatService', new GroupChatService(db, io, services.notificationService));
    setupSocketHandlers(io, {
        prisma: db,
        socketRateLimiter: req('./middleware/socketRateLimiter'),
        ...services,
        webrtcSocketService: undefined,
        pushIfOffline: createPushIfOffline(io, db),
        emitBalanceUpdate: createEmitBalanceUpdate(io, db),
    });

    // Only the chat routes, in the order the server mounts them. Money
    // transfers between friends are not part of this lab.
    app.use('/api/friends/transfer', (r, s) => s.sendStatus(404));
    app.use('/api/chat', req('./routes/chatRoutes'));
    app.use('/api/chat-upload', req('./routes/chatUploadRoutes'));
    app.use('/api/friends', req('./routes/friendRoutes'));
    app.use('/api/messages', req('./routes/messageActionRoutes'));
    app.use('/api/group-chats', req('./routes/groupChatRoutes'));
    app.use('/api/chat', req('./routes/chatUploadRoutesExtended'));
    req('./src/middleware/errorHandler').mountErrorHandlers(app, { isProduction: false });
    await new Promise((ok, no) => server.once('error', no).listen(PORT, HOST, ok));
    return { db };
}

// ── The checks ──────────────────────────────────────────────────────────────
const totals = { pass: 0, fail: 0 };
// What the server must do. A miss fails the run.
function check(name, ok, seen) {
    totals[ok ? 'pass' : 'fail']++;
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : '  saw ' + JSON.stringify(seen)}`);
}

const settle = (ms = 400) => new Promise((ok) => setTimeout(ok, ms));

async function api(user, method, url, body) {
    const form = body instanceof FormData;
    const r = await fetch(`http://${HOST}:${PORT}${url}`, {
        method,
        headers: {
            ...(user ? { 'x-lab-user': String(user) } : {}),
            ...(body && !form ? { 'content-type': 'application/json' } : {}),
        },
        body: form ? body : body && JSON.stringify(body),
    });
    const text = await r.text();
    let data = text;
    try {
        data = JSON.parse(text);
    } catch {
        // Not every refusal is JSON.
    }
    return { status: r.status, data };
}

function client(token) {
    const { io } = require('socket.io-client');
    const socket = io(`http://${HOST}:${PORT}`, {
        auth: token ? { token } : {},
        transports: ['websocket'],
        reconnection: false,
        forceNew: true,
    });
    const events = [];
    socket.onAny((name, data) => events.push({ name, data }));
    return {
        socket,
        emit: (name, data) => socket.emit(name, data),
        got: (name, match = () => true) => events.filter((e) => e.name === name && match(e.data || {})),
        async wait(name, match = () => true) {
            for (let i = 0; i < 100; i++) {
                const hit = events.find((e) => e.name === name && match(e.data || {}));
                if (hit) return hit.data;
                await settle(50);
            }
            return null;
        },
        opened: new Promise((ok) => {
            socket.once('connect', () => ok(true));
            socket.once('connect_error', (e) => ok(e.message));
        }),
    };
}
const tokenOf = async (user) => (await api(user, 'GET', '/lab/token')).data.token;

async function befriend(a, b) {
    const asked = await api(a, 'POST', '/api/friends/request', { addresseeId: b });
    return asked.data.friendship.id;
}

async function round(db, n) {
    console.log(`\nROUND ${n}`);
    const mark = `r${n}-${randomBytes(3).toString('hex')}`;
    const live = {};
    for (const id of [AMA, KOJO, ESI, STRANGER]) {
        live[id] = client(await tokenOf(id));
        check(`profile ${id} connects a socket`, (await live[id].opened) === true, await live[id].opened);
    }

    console.log('\n- Sign-in');
    const noToken = client();
    check('a socket with no token is refused', (await noToken.opened) !== true, await noToken.opened);
    const forged = client(jwt.sign({ id: AMA, tokenVersion: 0 }, 'not-the-secret'));
    check('a socket with a forged token is refused', (await forged.opened) !== true, await forged.opened);
    const banned = client(await tokenOf(BANNED));
    check('a banned profile cannot open a socket',
        (await banned.opened) === 'Authentication failed: Account is banned.', await banned.opened);
    await db.user.update({ where: { id: STRANGER }, data: { tokenVersion: 1 } });
    const stale = client(await tokenOf(STRANGER));
    check('a socket with a superseded token is refused',
        (await stale.opened) === 'Authentication failed: Token superseded. Please refresh.', await stale.opened);
    await db.user.update({ where: { id: STRANGER }, data: { tokenVersion: 0, isDeleted: true } });
    const deleted = client(await tokenOf(STRANGER));
    check('a deleted profile cannot open a socket',
        (await deleted.opened) === 'Authentication failed: User no longer exists.', await deleted.opened);
    await db.user.update({ where: { id: STRANGER }, data: { isDeleted: false } });
    for (const c of [noToken, forged, banned, stale, deleted]) c.socket.close();
    let r = await api(null, 'GET', '/api/group-chats');
    check('a request with no sign-in is refused', r.status === 401, r);
    r = await api(BANNED, 'POST', '/api/group-chats', { name: 'No' });
    check('a banned profile cannot create a group', r.status === 403, r);

    console.log('\n- Direct chat: who gets in');
    const f = await befriend(AMA, KOJO);
    const chat = `/api/friends/chat/${f}/messages`;
    r = await api(AMA, 'POST', chat, { content: 'too early' });
    check('no message before the request is accepted', r.status === 403, r);
    r = await api(STRANGER, 'PUT', `/api/friends/request/${f}/accept`);
    check('a stranger cannot accept the request', r.status === 403, r);
    r = await api(KOJO, 'PUT', `/api/friends/request/${f}/accept`);
    check('the invited friend accepts', r.status === 200, r);
    const g2 = await befriend(KOJO, ESI);
    await api(ESI, 'PUT', `/api/friends/request/${g2}/accept`);
    for (const id of [AMA, KOJO, STRANGER]) live[id].emit('join_friend_chat', { friendshipId: f });
    for (const id of [AMA, KOJO]) {
        check(`profile ${id} joins the live chat`, await live[id].wait('friend_chat_joined', (d) => d.friendshipId === f));
    }
    check('a stranger is refused the live chat',
        (await live[STRANGER].wait('friend_chat_error'))?.reason === 'not_participant');

    console.log('\n- Direct chat: text');
    r = await api(AMA, 'POST', chat, { content: `hello ${mark}`, senderId: STRANGER, metadata: { transferId: 'x' } });
    if (r.status !== 201) {
        check('a text sends as the signed-in profile', false, r);
        throw new Error('No direct message could be stored; the rest cannot run');
    }
    const hello = r.data.message;
    check('a text sends as the signed-in profile', hello.senderId === AMA, r);
    check('client metadata is not stored',
        (await db.directMessage.findUnique({ where: { id: hello.id } })).metadata === null);
    check('the friend gets it live', await live[KOJO].wait('friend_message', (d) => d.id === hello.id));
    await settle();
    const copies = live[KOJO].got('friend_message', (d) => d.id === hello.id).length;
    check('an open chat gets one live copy of a REST message', copies === 1, { copies });
    r = await api(AMA, 'POST', chat, { content: 'fake', messageType: 'TRANSFER_SENT' });
    check('a money card cannot be typed by hand', r.status === 400 && r.data.code === 'MESSAGE_TYPE_NOT_ALLOWED', r);
    r = await api(AMA, 'POST', chat, { content: '   ' });
    check('an empty text is refused', r.status === 400, r);
    live[KOJO].emit('send_friend_message_v2', {
        friendshipId: f, content: `reply ${mark}`, localId: `l-${mark}`, senderId: STRANGER,
        replyToId: hello.id, replyToText: hello.content, replyToSenderName: 'local1',
    });
    const ack = await live[KOJO].wait('message_ack', (d) => d.localId === `l-${mark}`);
    check('a socket reply is acknowledged with its local id', ack?.status === 'sent', live[KOJO].got('message_error'));
    const reply = await live[AMA].wait('new_friend_message', (d) => d.localId === `l-${mark}`);
    check('the reply arrives live, from the real sender', reply?.senderId === KOJO && reply?.replyToId === hello.id, reply);
    for (const id of [AMA, KOJO]) {
        r = await api(id, 'GET', chat);
        check(`profile ${id} reads the same two messages in order`,
            JSON.stringify(r.data.messages?.map((m) => m.id)) === JSON.stringify([hello.id, ack?.id]), r);
    }
    for (const id of [ESI, STRANGER]) {
        r = await api(id, 'GET', chat);
        check(`profile ${id} cannot read the chat`, r.status === 403 && !r.data.messages, r);
    }
    r = await api(STRANGER, 'POST', chat, { content: 'let me in' });
    check('a stranger cannot write over REST', r.status === 403, r);
    live[STRANGER].emit('send_friend_message_v2', { friendshipId: f, content: 'let me in' });
    check('a stranger cannot write over a socket',
        (await live[STRANGER].wait('friend_error'))?.reason === 'not_participant');
    r = await api(KOJO, 'GET', '/api/friends/chat/unread-count');
    check('the friend has one unread message', r.data.unreadCount === 1, r);
    r = await api(STRANGER, 'PUT', `/api/friends/chat/${f}/read`);
    check('a stranger cannot mark it read', r.status === 403, r);
    r = await api(KOJO, 'PUT', `/api/friends/chat/${f}/read`);
    check('the friend marks it read', r.data.count === 1, r);
    check('the sender gets the read receipt',
        (await live[AMA].wait('friend_messages_read', (d) => d.friendshipId === f))?.readBy === KOJO);

    console.log('\n- Media');
    const picture = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
    const file = (bytes, type, name, extra = {}) => {
        const form = new FormData();
        for (const [k, v] of Object.entries(extra)) form.append(k, v);
        form.append('file', new Blob([bytes], { type }), name);
        return form;
    };
    r = await api(null, 'POST', '/api/chat/upload/image', file(picture, 'image/png', 'a.png'));
    check('an upload with no sign-in is refused', r.status === 401, r);
    r = await api(AMA, 'POST', '/api/chat/upload/image', file(Buffer.from('x'), 'text/html', 'a.html'));
    check('a page is refused as a picture', r.status >= 400 && !r.data.url, r);
    r = await api(AMA, 'POST', '/api/chat/upload/image', file(picture, 'image/png', 'a.png'));
    const photo = r.data;
    check('a picture uploads', r.status === 200 && photo.size === picture.length, r);
    if (new URL(photo.url).origin !== process.env.SERVER_BASE_URL) throw new Error('Expected a local picture');
    const response = await fetch(photo.url, { redirect: 'error' });
    const back = Buffer.from(await response.arrayBuffer());
    const expected = await req('./services/uploadCleaner').cleanPicture(picture);
    check('the cleaned picture comes back byte for byte',
        response.status === 200 && response.headers.get('content-type') === 'image/png' &&
        back.equals(expected.buffer), { bytes: back.length });
    const pixels = data => req('sharp')(data).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    const original = await pixels(picture);
    const delivered = await pixels(back);
    check('the received picture keeps every pixel of the test image',
        original.info.width === delivered.info.width && original.info.height === delivered.info.height &&
        original.data.equals(delivered.data));
    r = await api(AMA, 'POST', chat, { messageType: 'IMAGE', content: 'no file' });
    check('a picture message needs its file', r.status === 400, r);
    r = await api(AMA, 'POST', chat, {
        messageType: 'IMAGE', content: `caption ${mark}`, mediaUrl: photo.url, mediaMimeType: photo.mimeType, mediaSize: photo.size,
    });
    const imageMsg = r.data.message;
    check('a picture message sends', r.status === 201, r);
    const gotImage = await live[KOJO].wait('friend_message', (d) => d.id === imageMsg?.id);
    check('the friend gets the picture address live', gotImage?.mediaUrl === photo.url && gotImage?.messageType === 'IMAGE', gotImage);
    r = await api(KOJO, 'POST', '/api/chat/upload/audio',
        file(Buffer.from('voice'), 'audio/mp4', 'v.m4a', { duration: '3', waveformPeaks: '[1,5,2]' }));
    const voice = r.data;
    check('a voice note uploads with its length and wave', voice.duration === 3 && voice.waveformPeaks?.length === 3, r);
    r = await api(KOJO, 'POST', chat, {
        messageType: 'AUDIO', mediaUrl: voice.url, mediaDuration: voice.duration, mediaWaveformPeaks: voice.waveformPeaks,
    });
    const stored = (await api(AMA, 'GET', chat)).data.messages?.find((m) => m.id === r.data.message?.id);
    check('the voice note is stored whole', stored?.mediaDuration === 3 && stored?.mediaWaveformPeaks?.[1] === 5, stored || r);
    r = await api(KOJO, 'POST', '/api/chat/upload/document', file(Buffer.from('%PDF-1.4'), 'application/pdf', 'd.pdf'));
    check('a document uploads', r.status === 200 && r.data.filename === 'd.pdf', r);
    // The older chunk route. Everything it writes lands in the scratch folder.
    const chunk = (localId, name) => {
        const form = new FormData();
        const fields = {
            userId: String(AMA), context: 'friend', contextId: f, localId, mediaType: 'DOCUMENT',
            filename: name, totalBytes: '4', chunkIndex: '0', chunkCount: '1',
        };
        for (const [k, v] of Object.entries(fields)) form.append(k, v);
        form.append('chunk', new Blob([Buffer.from('test')]), 'chunk');
        return form;
    };
    r = await api(null, 'POST', '/api/chat-upload/chunk', chunk(`plain-${mark}`, 'a.txt'));
    check('the chunk upload needs a sign-in', r.status === 401, r);
    r = await api(AMA, 'POST', '/api/chat-upload/chunk', chunk(mark, 'a.txt'));
    check('the retired chunk route refuses signed-in uploads', r.status === 410, r);
    const written = fs.readdirSync(scratch, { recursive: true }).map(String).filter((x) => x.includes(mark));
    check('an upload to the chunk route with no sign-in writes no file', written.length === 0, written);

    console.log('\n- Edit and delete');
    const edit = (user, id, text) => api(user, 'PUT', `/api/friends/chat/messages/${id}/edit`, { newContent: text });
    r = await edit(KOJO, hello.id, 'not mine');
    check('the friend cannot edit it', r.status === 403, r);
    r = await edit(STRANGER, hello.id, 'not mine');
    check('a stranger cannot edit it', r.status === 403, r);
    r = await edit(AMA, hello.id, `edited ${mark}`);
    check('the author edits it', r.status === 200 && r.data.message.editedAt, r);
    await settle();
    check('a REST edit reaches the open chat live',
        live[KOJO].got('message_edited', (d) => d.messageId === hello.id).length > 0, 'no event');
    live[AMA].emit('edit_message', { messageId: hello.id, newContent: `edited twice ${mark}`, context: 'friend' });
    check('a socket edit reaches the friend live',
        await live[KOJO].wait('message_edited', (d) => d.messageId === hello.id && d.newContent === `edited twice ${mark}`));
    const seenByKojo = (await api(KOJO, 'GET', chat)).data.messages.find((m) => m.id === hello.id);
    check('the friend reads the new text', seenByKojo.content === `edited twice ${mark}`, seenByKojo);
    check('the friend is not sent the text that was replaced', !seenByKojo.editedContent, { editedContent: seenByKojo.editedContent });
    await db.directMessage.update({ where: { id: ack.id }, data: { createdAt: new Date(Date.now() - 16 * 60000) } });
    r = await edit(KOJO, ack.id, 'late');
    check('an edit after fifteen minutes is refused', r.status === 400, r);
    r = await api(AMA, 'POST', chat, { content: `regret ${mark}` });
    const regret = r.data.message;
    r = await api(KOJO, 'DELETE', `/api/friends/chat/messages/${regret.id}`);
    check('the friend cannot delete it', r.status === 403, r);
    r = await api(AMA, 'DELETE', `/api/friends/chat/messages/${regret.id}`);
    check('the author deletes it', r.status === 200 && r.data.message.deletedAt, r);
    const ghost = (await api(KOJO, 'GET', chat)).data.messages.find((m) => m.id === regret.id);
    check('the text of a deleted message is not sent out', !ghost?.content, { content: ghost?.content });

    console.log('\n- Group chat');
    r = await api(AMA, 'POST', '/api/group-chats', { name: `Lab ${mark}`, initialMemberIds: [KOJO, ESI] });
    const g = r.data.group?.id;
    check('a group is made with three members', r.status === 201 && r.data.group.members.length === 3, r);
    const wall = `/api/group-chats/${g}/messages`;
    r = await api(STRANGER, 'POST', '/api/group-chats', { name: `Other ${mark}` });
    const other = r.data.group.id;
    for (const id of [AMA, KOJO, ESI, STRANGER]) live[id].emit('join_group', { groupId: g });
    for (const id of [AMA, KOJO, ESI]) {
        check(`member ${id} joins the live group`, await live[id].wait('group_joined', (d) => d.groupId === g));
    }
    check('a stranger is refused the live group', (await live[STRANGER].wait('group_error'))?.reason === 'not_member');
    r = await api(AMA, 'POST', wall, { content: `all ${mark}` });
    const all = r.data.message;
    check('a member posts to the group', r.status === 201 && all.senderId === AMA, r);
    for (const id of [KOJO, ESI]) {
        check(`member ${id} gets it live`, await live[id].wait('new_group_message', (d) => d.id === all?.id));
    }
    await settle();
    check('the sender is not sent an echo', live[AMA].got('new_group_message', (d) => d.id === all?.id).length === 0);
    live[KOJO].emit('send_group_message', { groupId: g, content: `sock ${mark}`, localId: `g-${mark}`, senderId: ESI });
    const gack = await live[KOJO].wait('message_ack', (d) => d.localId === `g-${mark}`);
    check('a socket group post is acknowledged', gack?.id, live[KOJO].got('message_error'));
    check('it arrives from the real sender',
        (await live[ESI].wait('new_group_message', (d) => d.localId === `g-${mark}`))?.senderId === KOJO);
    r = await api(ESI, 'POST', wall, {
        type: 'IMAGE', media: { url: photo.url, type: 'IMAGE', mimeType: 'image/png', size: photo.size },
    });
    const groupImage = r.data.message;
    check('a picture posts to the group', r.status === 201 && groupImage.mediaUrl === photo.url, r);
    check('members get the picture live',
        (await live[AMA].wait('new_group_message', (d) => d.id === groupImage?.id))?.mediaUrl === photo.url);
    r = await api(ESI, 'POST', wall, { type: 'SUSU_EVENT', content: 'paid' });
    check('a Susu card cannot be typed by hand', r.status === 400 && r.data.code === 'MESSAGE_TYPE_NOT_ALLOWED', r);
    live[KOJO].emit('edit_message', { messageId: gack.id, newContent: `fixed ${mark}`, context: 'group' });
    check('the author edits a group post live',
        (await live[AMA].wait('message_edited', (d) => d.messageId === gack.id))?.newContent === `fixed ${mark}`);
    live[ESI].emit('edit_message', { messageId: gack.id, newContent: 'hijack', context: 'group' });
    await settle();
    check('another member cannot edit it',
        (await db.groupMessage.findUnique({ where: { id: gack.id } })).content === `fixed ${mark}`);

    console.log('\n- Forward');
    const forward = (user, messageId, fromContext, toContext, toConversationId) =>
        api(user, 'POST', '/api/messages/forward', { messageId, fromContext, toContext, toConversationId });
    r = await forward(KOJO, hello.id, 'friend', 'group', g);
    const sentOn = r.data.data?.id;
    check('an edited text forwards to a group with its new words', r.data.data?.content === `edited twice ${mark}`, r);
    check('members get the forward live', sentOn && await live[ESI].wait('new_group_message', (d) => d.id === sentOn));
    r = await forward(KOJO, imageMsg.id, 'direct', 'direct', g2);
    const picOn = r.data.data;
    check('a picture forwards to another friend', picOn?.mediaUrl === photo.url && picOn?.receiverId === ESI, r);
    check('that friend gets it live', picOn && await live[ESI].wait('friend_message', (d) => d.id === picOn.id));
    r = await forward(ESI, groupImage.id, 'group', 'direct', g2);
    check('a group picture forwards to a friend', r.status === 200 && r.data.data.mediaUrl === photo.url, r);
    r = await forward(STRANGER, hello.id, 'direct', 'group', other);
    check('a stranger cannot forward a direct message out', r.status === 404, r);
    r = await forward(STRANGER, all.id, 'group', 'group', other);
    check('a stranger cannot forward a group post out', r.status === 404, r);
    r = await forward(AMA, hello.id, 'direct', 'direct', g2);
    check('nobody forwards into a chat they are not in', r.status === 403, r);
    r = await forward(AMA, hello.id, 'direct', 'group', other);
    check('nobody forwards into a group they are not in', r.status === 403, r);
    r = await forward(AMA, regret.id, 'direct', 'group', g);
    check('a deleted message does not forward', r.status === 400, r);
    const system = await db.groupMessage.findFirst({ where: { groupId: g, type: 'SYSTEM' } });
    r = await forward(AMA, system.id, 'group', 'direct', f);
    check('a system card does not forward', r.data.code === 'MESSAGE_NOT_FORWARDABLE', r);

    console.log('\n- Isolation');
    for (const [name, url] of [
        ['details', `/api/group-chats/${g}`], ['posts', wall], ['paged posts', `/api/group-chats/${g}/messages-v2`],
    ]) {
        r = await api(STRANGER, 'GET', url);
        check(`a stranger cannot read group ${name}`,
            [400, 403, 404].includes(r.status) && !r.data.messages && !r.data.group, r);
    }
    r = await api(STRANGER, 'POST', wall, { content: 'let me in' });
    check('a stranger cannot post to the group', r.status === 403 && r.data.code === 'NOT_A_MEMBER' && r.data.success === false, r);
    // The first event is the one the app sends.
    live[ESI].emit('mark_messages_read', { context: 'group', contextId: g, upToMessageId: all.id });
    live[ESI].emit('group_mark_read', { groupId: g, lastMessageId: all.id });
    await settle(1000);
    const receipts = live[AMA].got('group_messages_read', d => d.groupId === g && d.readerUserId === ESI && d.upToMessageId === all.id);
    const updates = live[AMA].got('group_read_cursor_updated', d => d.groupId === g && d.userId === ESI && d.lastMessageId === all.id);
    check('both protocols announce one forward move for the same read', receipts.length === 1 && updates.length === 1, { receipts, updates });
    r = await api(AMA, 'GET', `/api/group-chats/${g}/read-status`);
    check('a member can read the saved position', r.status === 200 &&
        r.data.cursors.some(c => c.groupId === g && c.userId === ESI && c.lastReadMsgId === all.id), r);
    r = await api(STRANGER, 'GET', `/api/group-chats/${g}/read-status`);
    check('a stranger is refused the group read list', [403, 404].includes(r.status), r);
    for (const body of [
        { query: mark },
        { query: mark, context: 'group', conversationId: g },
        { query: mark, context: 'direct', conversationId: f },
    ]) {
        r = await api(STRANGER, 'POST', '/api/messages/search', body);
        check(`a stranger finds nothing by search (${body.context || 'all'})`, r.status === 200 && r.data.data.length === 0, r);
    }
    r = await api(AMA, 'POST', '/api/messages/search', { query: mark });
    check('a member does find messages by search', r.data.data?.length > 0, r);
    r = await api(STRANGER, 'PATCH', `/api/messages/direct/${hello.id}/star`);
    check('a stranger cannot star a direct message', r.status === 404, r);
    await api(AMA, 'PATCH', `/api/messages/direct/${hello.id}/star`);
    r = await api(AMA, 'GET', '/api/messages/starred');
    check('a starred message is listed for the person who starred it', r.data.data?.some((m) => m.id === hello.id), r);
    r = await api(KOJO, 'GET', '/api/messages/starred');
    check('a star is private to the person who set it', r.status === 200 && Array.isArray(r.data.data) &&
        !r.data.data.some(m => m.id === hello.id), r);
    const star = '/api/messages/direct/' + hello.id + '/star';
    r = await api(KOJO, 'PATCH', star);
    check('the friend can star independently', r.data.data?.isStarred === true, r);
    r = await api(AMA, 'PATCH', star);
    check('the author can remove only their own star', r.data.data?.isStarred === false, r);
    r = await api(KOJO, 'GET', '/api/messages/starred');
    check('the friend keeps their own star', r.data.data?.some(m => m.id === hello.id), r);
    r = await api(ESI, 'PUT', `/api/group-chats/${g}/chat-preferences`, { muted: true });
    check('a member mutes the group', r.data.muted === true, r);
    r = await api(KOJO, 'GET', '/api/group-chats');
    check('the mute is private to that member', r.data.groups?.find((x) => x.id === g)?.muted === false, r);
    r = await api(STRANGER, 'GET', '/api/group-chats');
    check('a stranger does not see the group in their list', r.status === 200 && !r.data.groups.some((x) => x.id === g), r);
    live[STRANGER].emit('delete_message', { messageId: all.id, context: 'group', contextId: other });
    await settle();
    check('an admin of another group cannot delete a post here',
        (await db.groupMessage.findUnique({ where: { id: all.id } })).deletedAt === null);
    r = await api(KOJO, 'DELETE', `/api/group-chats/${g}/members/${ESI}`, {});
    check('an ordinary member cannot remove anyone', r.status === 403 && r.data.code === 'ADMIN_ONLY' && r.data.success === false, r);
    r = await api(AMA, 'DELETE', `/api/group-chats/${g}/members/${ESI}`, {});
    check('the admin removes a member', r.status === 200, r);
    r = await api(ESI, 'GET', wall);
    check('the removed member cannot read the group', r.status === 403 && r.data.code === 'NOT_A_MEMBER' && r.data.success === false && !r.data.messages, r);
    r = await api(ESI, 'POST', wall, { content: 'still here' });
    check('the removed member cannot post', r.status === 403 && r.data.code === 'NOT_A_MEMBER' && r.data.success === false, r);
    r = await api(AMA, 'POST', wall, { content: `after ${mark}` });
    const after = r.data.message.id;
    check('the group goes on without them', await live[KOJO].wait('new_group_message', (d) => d.id === after));
    await settle();
    check('a removed member stops getting live posts',
        live[ESI].socket.connected && live[ESI].got('new_group_message', (d) => d.id === after).length === 0,
        { connected: live[ESI].socket.connected, got: live[ESI].got('new_group_message', (d) => d.id === after) });
    live[ESI].emit('join_group', { groupId: g });
    check('a removed member cannot rejoin the live group',
        (await live[ESI].wait('group_error'))?.reason === 'not_member');
    // Presence events reach every connected profile by design; chat events must not.
    const leaked = ['friend_message', 'new_friend_message', 'message_edited', 'message_deleted', 'friend_messages_read',
        'group_messages_read', 'group_read_cursor_updated', 'new_group_message'].flatMap((e) => live[STRANGER].got(e));
    check('the stranger, connected throughout, heard none of it',
        live[STRANGER].socket.connected && leaked.length === 0, leaked);

    // Leave the profiles as they were, so the next round starts clean.
    for (const [user, id] of [[AMA, f], [KOJO, g2]]) await api(user, 'DELETE', `/api/friends/${id}`);
    r = await api(AMA, 'GET', chat);
    check('an ended friendship closes its chat', r.status === 404, r);
    for (const c of Object.values(live)) c.socket.close();
    await settle();
}

function guards() {
    console.log('\nGUARDS');
    const refused = (run, words) => {
        try {
            run();
            return false;
        } catch (e) {
            return e.message.includes(words);
        }
    };
    check('outside connections are refused', refused(() => net.connect(443, '192.0.2.1'), 'outside connection'));
    check('outside name lookups are refused', refused(() => dns.lookup('example.invalid', () => {}), 'outside name'));
    // The name does not exist, so nothing could run even if the guard failed.
    check('installers are refused', refused(() => req('./infra/install-chat-lab-probe.js'), 'an installer'));
    check('writes inside the checkout are refused',
        refused(() => fs.mkdirSync(path.join(root, 'test-support')), 'inside the checkout'));
}

(async () => {
    const { db } = await start();
    console.log('READY');
    if (STEP !== 'check') {
        setTimeout(() => process.exit(0), 1200000);
        return;
    }
    guards();
    for (let n = 1; n <= ROUNDS; n++) await round(db, n);
    console.log(`\n${totals.pass} passed, ${totals.fail} failed (${ROUNDS} rounds)`);
    process.exit(totals.fail ? 1 : 0);
})().catch((e) => {
    console.error(String(e.stack || e).slice(-1500));
    process.exit(1);
});
