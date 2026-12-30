// Local integration fixture only. The temporary database, the uploaded files
// and all identities disappear when this process exits. The real routes,
// sign-in check, rights and services run; only the sign-in itself is replaced
// (x-lab-user). With `check` it drives itself over HTTP, then stops.
if (require.main !== module || process.env.PUBLISHING_LAB !== '1') {
    throw new Error('Run only as a standalone local publishing lab with PUBLISHING_LAB=1');
}
const HOST = '127.0.0.1';
const PORT = 53124;
const DB_PORT = 55490;
const BASE_URL = `http://${HOST}:${PORT}`;
const CHECK = process.argv[2] === 'check';
const { randomBytes } = require('node:crypto');
process.env.NODE_ENV = 'test';
process.env.DATABASE_URL = `postgresql://postgres:postgres@${HOST}:${DB_PORT}/postgres?connection_limit=1&max_idle_connection_lifetime=0&sslmode=disable`;
process.env.REDIS_URL = '';
process.env.JWT_SECRET = randomBytes(48).toString('hex');
// No cloud storage: the upload service takes its local file path.
process.env.CLOUDINARY_CLOUD_NAME = '';
process.env.CLOUDINARY_API_KEY = '';
process.env.CLOUDINARY_API_SECRET = '';
process.env.CLOUDINARY_URL = '';
process.env.SERVER_BASE_URL = BASE_URL;
// The schema tool runs as its own process, outside the guard below.
process.env.CHECKPOINT_DISABLE = '1';

// The routers load many services. None may reach a provider or run an
// installer from here: connections leave for loopback only.
const refused = [];
const net = require('node:net');
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function guarded(...args) {
    const first = Array.isArray(args[0]) ? args[0][0] : args[0];
    const host = first && typeof first === 'object' ? first.host : typeof args[1] === 'string' ? args[1] : undefined;
    const local = first && typeof first === 'object' && first.path;
    if (!local && host && ![HOST, 'localhost', '::1'].includes(host)) {
        refused.push(host);
        throw new Error('Publishing lab refused an outside connection');
    }
    return connect.apply(this, args);
};
require('node:dgram').Socket.prototype.send = () => {
    refused.push('udp');
    throw new Error('Publishing lab refused a datagram');
};
const Module = require('node:module');
const load = Module._load;
Module._load = function guarded(name, ...rest) {
    if (/infra[\\/]install-/.test(name)) throw new Error('Publishing lab refused an installer');
    return load.call(this, name, ...rest);
};

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const root = path.resolve(__dirname, '..');

// The upload service writes to <checkout>/uploads. Those writes go to a
// temporary folder instead, removed on exit.
const media = fs.mkdtempSync(path.join(os.tmpdir(), 'azm-publishing-lab-'));
const uploads = path.join(root, 'uploads');
for (const name of ['mkdirSync', 'writeFileSync']) {
    const real = fs[name];
    fs[name] = (target, ...rest) => {
        const inside = typeof target === 'string' ? path.relative(uploads, path.resolve(target)) : '..';
        const redirect = !inside.startsWith('..') && !path.isAbsolute(inside);
        return real(redirect ? path.join(media, inside) : target, ...rest);
    };
}
process.on('exit', () => fs.rmSync(media, { recursive: true, force: true }));
process.on('SIGINT', () => process.exit(0));

const req = Module.createRequire(path.join(root, 'package.json'));
const { PGlite } = req('@electric-sql/pglite');
const { PGLiteSocketServer } = require('@electric-sql/pglite-socket');
const { PrismaClient } = req('@prisma/client');
const express = req('express');
const jwt = req('jsonwebtoken');
const { execFileSync } = require('node:child_process');

const SHOP = 'publishing-lab';
const OTHER = 'other-lab';

(async () => {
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
    // The public listing counts expired holds before resolving cedi prices.
    // Prisma's model alone omits stockReserved and the reservation triggers.
    // Use the real rules on this disposable database, including size returns.
    for (const folder of [
        '20260829_retail_inventory_reservations',
        '20261226102000_size_stock',
    ]) {
        await pg.exec(fs.readFileSync(path.join(root, 'prisma', 'migrations', folder, 'migration.sql'), 'utf8'));
    }
    const socket = new PGLiteSocketServer({ db: pg, port: DB_PORT, host: HOST });
    await socket.start();
    const db = new PrismaClient({ datasourceUrl: process.env.DATABASE_URL });

    // 1 owner, 2 manager, 3 customer who follows the shop and is the owner's
    // friend, 4 owner of another shop, 5 cashier.
    for (let id = 1; id <= 5; id++) {
        await db.user.create({
            data: { id, username: 'local' + id, email: 'test' + id + '@example.invalid', password: 'disabled' },
        });
    }
    const shop = (id, userId, bizId) =>
        db.businessProfile.create({
            data: { id, userId, bizId, businessName: 'Local ' + id, category: 'RETAIL', kybStatus: 'VERIFIED' },
        });
    await shop(SHOP, 1, 'BIZ-PUBLISHING-LAB');
    await shop(OTHER, 4, 'BIZ-OTHER-LAB');
    // A curated item beyond the default page, with hidden and cross-store
    // neighbours. The mobile publish journey reads these over public HTTP.
    await db.businessProduct.createMany({ data: Array.from({ length: 54 }, (_, index) => ({
        id: 'pick-' + index,
        name: 'Item ' + String(index).padStart(2, '0'),
        slug: 'item-' + index,
        category: 'RETAIL',
        businessProfileId: index === 53 ? OTHER : SHOP,
        isActive: index !== 52,
        isAvailable: index !== 51,
        stockQty: index === 50 ? 0 : 8,
    })) });
    // Staff hold exactly what their role is given on hiring.
    const { EMPLOYEE_ROLE_TEMPLATES } = req('./config/permissionTemplates');
    for (const [userId, role] of [[2, 'MANAGER'], [5, 'CASHIER']]) {
        await db.businessEmployee.create({
            data: { userId, businessProfileId: SHOP, role, permissions: EMPLOYEE_ROLE_TEMPLATES[role].permissions },
        });
    }
    await db.friendship.create({ data: { requesterId: 1, addresseeId: 3, status: 'ACCEPTED' } });
    await db.businessFollower.create({ data: { businessProfileId: SHOP, customerId: 3 } });
    // Themes are platform data with no writer in these routes: one free, one
    // that needs a stake.
    const theme = (key, tier) =>
        db.businessStorefrontTheme.create({ data: { key, name: 'Local ' + key, tier, tokenSet: { accent: '#123456' } } });
    await theme('classic_light', 'FREE');
    await theme('ember', 'NITRO_BRONZE');

    const app = express();
    app.set('prisma', db);
    // As src/services/registry.js builds it, without live updates or boosts.
    const StoryService = req('./services/storyService');
    app.set('storyService', new StoryService(null, db, null, null));
    app.use(express.json());
    app.use('/uploads', req('./src/middleware/localStoryMedia'), express.static(media));
    app.use((r, s, next) => {
        // No test user means signed out, so public reads and refusals are real.
        delete r.headers.authorization;
        if (r.get('x-lab-user') === undefined) return next();
        const id = Number(r.get('x-lab-user'));
        if (![1, 2, 3, 4, 5].includes(id)) return s.sendStatus(401);
        r.headers.authorization =
            'Bearer ' + jwt.sign({ id, username: 'local' + id, tokenVersion: 0 }, process.env.JWT_SECRET, { expiresIn: '1m' });
        next();
    });
    // Only what the round trip uses, in the order the server mounts it.
    const only = (pattern) => (r, s, next) => (pattern.test(r.path) ? next() : s.sendStatus(404));
    app.use('/api/stories', only(/^\/(feed|\d+(\/view)?)?$/), req('./routes/storyRoutes'));
    app.use('/api/marketplace', only(/^\/business\/[^/]+\/stories$/), req('./routes/marketplaceRoutes'));
    const experience = req('./routes/storefrontExperienceRoutes');
    app.use('/api/storefront', (r, s, next) =>
        (r.path === '/me/experience' || r.path === '/publishing-lab/experience') ? experience(r, s, next) : next());
    const store = '/api/storefront';
    app.use(store, only(/^\/(themes|me\/(draft|published|publish|publish-safe|history|revert)|[^/]+\/(render|products))$/));
    app.use(store, req('./routes/storefrontDraftBootstrapSafeRoutes'));
    app.use(store, req('./routes/storefrontSaveDraftSafeRoutes'));
    app.use(store, req('./routes/storefrontDraftMutationRoutes'));
    app.use(store, req('./routes/storefrontRoutes'));

    await new Promise((resolve, reject) => app.listen(PORT, HOST, resolve).on('error', reject));
    console.log('READY');
    if (process.send) {
        process.on('disconnect', () => process.exit(0));
        process.send('ready');
    }
    setTimeout(() => process.exit(CHECK ? 1 : 0), CHECK ? 120000 : 1200000);
    if (CHECK) process.exit((await check(db)) ? 0 : 1);
})().catch((e) => {
    console.error(String(e.stack || e).slice(-1200));
    process.exit(1);
});

async function check(db) {
    const assert = require('node:assert/strict');
    let failed = 0;
    let passed = 0;
    const step = async (name, run) => {
        try {
            await run();
            passed++;
            console.log('PASS  ' + name);
        } catch (e) {
            failed++;
            console.log('FAIL  ' + name + '\n      ' + String(e.message).split('\n').slice(0, 8).join('\n      '));
        }
    };
    const call = async (user, method, url, body, headers = {}) => {
        const form = body instanceof FormData;
        const res = await fetch(BASE_URL + url, {
            method,
            headers: {
                ...(user ? { 'x-lab-user': String(user) } : {}),
                ...(body && !form ? { 'content-type': 'application/json' } : {}),
                ...headers,
            },
            body: form ? body : body && JSON.stringify(body),
        });
        const text = await res.text();
        let json = null;
        try { json = JSON.parse(text); } catch { /* not JSON */ }
        return { status: res.status, json, text };
    };
    const ok = (res, status = 200) => {
        assert.equal(res.status, status, `expected ${status}, got ${res.status}: ${res.text.slice(0, 300)}`);
        return res.json;
    };

    await step('the lab refuses outside connections and installers', async () => {
        assert.throws(() => net.connect({ host: '192.0.2.1', port: 9 }), /refused an outside connection/);
        assert.throws(() => req('./infra/install-none'), /refused an installer/);
        refused.length = 0;
    });

    // Stories
    const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
    // Publication strips embedded metadata and re-encodes the PNG. Verify
    // both the exact normalised bytes and the underlying pixels.
    const sharp = req('sharp');
    const cleanPng = await sharp(PNG).png().toBuffer();
    const refusedDelete = async (user, id) => {
        const denial = ok(await call(user, 'DELETE', `/api/stories/${id}`), 403);
        assert.equal(denial.success, false);
        assert.equal(denial.code, 'NOT_YOUR_STORY');
        assert.match(denial.message, /your own story/i);
    };
    const upload = (fields, bytes = PNG, type = 'image/png', name = 'story.png') => {
        const form = new FormData();
        for (const [k, v] of Object.entries(fields)) form.append(k, v);
        form.append('file', new Blob([bytes], { type }), name);
        return form;
    };
    const feedItem = async (user, id) =>
        ok(await call(user, 'GET', '/api/stories/feed')).groups.flatMap((g) => g.stories).find((s) => s.id === id);
    const onShop = async (user, id) =>
        ok(await call(user, 'GET', `/api/marketplace/business/${SHOP}/stories`)).stories.find((s) => s.id === id);
    let story;
    await step('story: signed out cannot create or read the feed', async () => {
        ok(await call(null, 'POST', '/api/stories', upload({ caption: 'No' })), 401);
        ok(await call(null, 'GET', '/api/stories/feed'), 401);
    });
    await step('story: owner uploads a picture for the shop', async () => {
        story = ok(await call(1, 'POST', '/api/stories', upload({ caption: 'Fresh today', linkedBizId: SHOP })), 201).story;
        assert.equal(story.userId, 1);
        assert.equal(story.businessProfileId, SHOP);
        const hours = (new Date(story.expiresAt) - new Date(story.createdAt)) / 3600000;
        assert.ok(Math.abs(hours - 24) < 0.01, 'expires after ' + hours + ' hours');
    });
    await step('story: customer reads it unseen in the feed and on the shop, with the same picture', async () => {
        const item = await feedItem(3, story.id);
        assert.equal(item.caption, 'Fresh today');
        assert.equal(item.seen, false);
        const shopItem = await onShop(3, story.id);
        assert.equal(shopItem.caption, 'Fresh today');
        assert.equal(shopItem.mediaUrl, item.mediaUrl);
        assert.equal(shopItem.expiresAt, story.expiresAt);
        assert.equal(item.expiresAt, story.expiresAt);
        const picture = await fetch(item.mediaUrl);
        assert.match(picture.headers.get('cache-control'), /no-store/);
        assert.equal(picture.status, 200);
        const served = Buffer.from(await picture.arrayBuffer());
        assert.ok(served.equals(cleanPng));
        assert.deepEqual(await sharp(served).raw().toBuffer(), await sharp(PNG).raw().toBuffer());
    });
    await step('story: an unrelated user does not get it in the feed', async () => {
        assert.equal(await feedItem(4, story.id), undefined);
    });
    await step('story: a view marks it seen for that customer only', async () => {
        ok(await call(3, 'POST', `/api/stories/${story.id}/view`, {}));
        assert.equal((await feedItem(3, story.id)).seen, true);
        assert.equal((await feedItem(1, story.id)).seen, false);
    });
    await step('story: the customer and another owner cannot remove it', async () => {
        for (const user of [3, 4]) {
            await refusedDelete(user, story.id);
        }
        assert.ok(await feedItem(3, story.id));
    });
    await step('story: owner removes it and it is gone for the customer', async () => {
        assert.deepEqual(ok(await call(1, 'DELETE', `/api/stories/${story.id}`)), { success: true, alreadyGone: false });
        assert.equal(await feedItem(3, story.id), undefined);
        assert.equal(await onShop(3, story.id), undefined);
        assert.deepEqual(ok(await call(1, 'DELETE', `/api/stories/${story.id}`)), { success: true, alreadyGone: true });
        assert.equal(await feedItem(3, story.id), undefined);
        assert.equal(await onShop(3, story.id), undefined);
    });

    // Storefront
    const draftUrl = '/api/storefront/me/draft';
    const publishUrl = '/api/storefront/me/publish-safe';
    const render = (user, id = SHOP) => call(user, 'GET', `/api/storefront/${id}/render`);
    const subtitle = (data) => data.layout.tiles.find((t) => t.widgetType === 'hero_header').props.subtitle;
    const edit = (draft, text, themeId = draft.themeId) => {
        const { schemaVersion, gridColumns, tiles } = draft.layoutJson;
        return {
            themeId,
            expectedUpdatedAt: draft.updatedAt,
            layoutJson: {
                schemaVersion,
                gridColumns,
                tiles: tiles.map((t) => (t.widgetType === 'hero_header' ? { ...t, props: { ...t.props, subtitle: text } } : t)),
            },
        };
    };
    const welcome = { version: 1, template: 'curtain', palette: 'logo', motion: 'reveal' };
    const changeWelcome = async (draft, value) => {
        ok(await call(2, 'PUT', '/api/storefront/me/experience', {
            expectedUpdatedAt: draft.updatedAt, welcome: value, welcomePlacement: 'left',
        }));
        return ok(await call(1, 'GET', draftUrl)).data;
    };
    let first;
    let saved;
    await step('storefront: signed out, a customer and a cashier cannot open, save or publish the draft', async () => {
        for (const [user, status] of [[null, 401], [3, 403], [5, 403]]) {
            ok(await call(user, 'GET', draftUrl), status);
            ok(await call(user, 'PUT', draftUrl, {}), status);
            ok(await call(user, 'POST', publishUrl, {}), status);
        }
    });
    await step('storefront: manager opens the draft, owner sees the same one', async () => {
        first = ok(await call(2, 'GET', draftUrl)).data;
        assert.equal(first.businessProfileId, SHOP);
        assert.equal(ok(await call(1, 'GET', draftUrl)).data.id, first.id);
    });
    await step('storefront: manager saves; the owner reads the change, the public does not', async () => {
        saved = ok(await call(2, 'PUT', draftUrl, edit(first, 'Version one'))).data;
        assert.equal(subtitle({ layout: ok(await call(1, 'GET', draftUrl)).data.layoutJson }), 'Version one');
        ok(await render(null), 404);
        ok(await render(3), 404);
    });
    await step('storefront: an old copy can be neither saved nor published', async () => {
        assert.equal(ok(await call(1, 'PUT', draftUrl, edit(first, 'Lost edit')), 409).code, 'STOREFRONT_DRAFT_STALE');
        ok(await call(1, 'POST', publishUrl, { expectedUpdatedAt: first.updatedAt }), 409);
        const stale = ok(await call(1, 'POST', '/api/storefront/me/publish', { expectedUpdatedAt: first.updatedAt }), 409);
        assert.equal(stale.code, 'STOREFRONT_DRAFT_STALE');
        ok(await render(3), 404);
    });
    await step('storefront: the merchant welcome stays private until publication', async () => {
        saved = await changeWelcome(saved, welcome);
        assert.deepEqual(saved.layoutJson.experience.welcome, welcome);
        ok(await render(3), 404);
    });
    await step('storefront: owner publishes; customer and signed-out visitor read it', async () => {
        ok(await call(1, 'POST', publishUrl, { expectedUpdatedAt: saved.updatedAt }));
        for (const user of [3, null]) {
            const live = ok(await render(user)).data;
            assert.equal(subtitle(live), 'Version one');
            assert.deepEqual(live.experience.welcome, welcome);
            assert.equal(live.experience.welcomePlacement, 'left');
        }
        const history = ok(await call(2, 'GET', '/api/storefront/me/history')).data;
        assert.equal(history[0].publishedBy, 1);
    });
    await step('storefront: a second edit stays private until published, then replaces the first', async () => {
        const reopened = ok(await call(2, 'GET', draftUrl)).data;
        assert.equal(subtitle({ layout: reopened.layoutJson }), 'Version one');
        const edited = ok(await call(2, 'PUT', draftUrl, edit(reopened, 'Version two'))).data;
        const next = await changeWelcome(edited, null);
        assert.deepEqual(ok(await render(3)).data.experience.welcome, welcome);
        assert.equal(subtitle(ok(await render(3)).data), 'Version one');
        ok(await call(2, 'POST', '/api/storefront/me/publish', { expectedUpdatedAt: next.updatedAt }));
        const history = ok(await call(2, 'GET', '/api/storefront/me/history')).data;
        assert.deepEqual(history.map(v => v.publishedBy), [2, 1]);
        const publicPage = ok(await render(3)).data;
        assert.equal(subtitle(publicPage), 'Version two');
        assert.equal(publicPage.experience?.welcome, undefined);
        assert.equal(subtitle({ layout: ok(await call(1, 'GET', '/api/storefront/me/published')).data.layoutJson }), 'Version two');
    });
    await step('storefront: a theme that needs a stake is refused and the live page stays', async () => {
        const themes = ok(await call(null, 'GET', '/api/storefront/themes')).data;
        const draft = ok(await call(1, 'GET', draftUrl)).data;
        const next = ok(await call(1, 'PUT', draftUrl, edit(draft, 'Version three', themes.find((t) => t.key === 'ember').id))).data;
        ok(await call(1, 'POST', publishUrl, { expectedUpdatedAt: next.updatedAt }), 402);
        const live = ok(await render(3)).data;
        assert.equal(subtitle(live), 'Version two');
        assert.equal(live.theme.key, 'classic_light');
    });
    await step('storefront: another owner publishes only their own shop', async () => {
        ok(await call(4, 'GET', draftUrl, undefined, { 'x-azaman-business': SHOP }), 403);
        ok(await call(4, 'POST', publishUrl, {}, { 'x-azaman-business': SHOP }), 403);
        const draft = ok(await call(4, 'GET', draftUrl)).data;
        assert.equal(draft.businessProfileId, OTHER);
        const next = ok(await call(4, 'PUT', draftUrl, edit(draft, 'Other shop'))).data;
        ok(await call(4, 'POST', publishUrl, { expectedUpdatedAt: next.updatedAt }));
        assert.equal(subtitle(ok(await render(3, OTHER)).data), 'Other shop');
        const publicPage = ok(await render(3)).data;
        assert.equal(subtitle(publicPage), 'Version two');
        assert.equal(publicPage.experience?.welcome, undefined);
    });

    // Story refusals. Each must leave no story and no file behind.
    const stored = () => (fs.existsSync(media) ? fs.readdirSync(media, { recursive: true }).filter((f) => /\.\w+$/.test(f)).length : 0);
    const refusedStory = async (user, status, ...form) => {
        const files = stored();
        const res = await call(user, 'POST', '/api/stories', upload(...form));
        ok(res, status);
        assert.equal(res.json.story, undefined);
        assert.equal(stored(), files, 'a refused story left a file');
        const shown = ok(await call(3, 'GET', `/api/marketplace/business/${SHOP}/stories`)).stories;
        assert.deepEqual(shown.filter((s) => s.caption === form[0].caption), []);
    };
    await step('story: another owner, a customer and a cashier cannot post in the shop\'s name', async () => {
        for (const user of [4, 3, 5]) await refusedStory(user, 403, { caption: 'Not from the shop', linkedBizId: SHOP });
    });
    await step('story: a business that does not exist is refused', async () => {
        await refusedStory(1, 403, { caption: 'Nowhere', linkedBizId: 'missing' });
    });
    await step('story: a text file is refused, also when it is called a picture', async () => {
        await refusedStory(1, 415, { caption: 'Text' }, Buffer.from('plain text file'), 'text/plain', 'story.txt');
        await refusedStory(1, 415, { caption: 'Text', linkedBizId: SHOP }, Buffer.from('plain text file'), 'image/png', 'story.png');
    });
    await step('story: manager posts for the shop and its follower reads it', async () => {
        const made = ok(await call(2, 'POST', '/api/stories', upload({ caption: 'From the manager', linkedBizId: SHOP })), 201).story;
        assert.equal(made.businessProfileId, SHOP);
        assert.equal((await onShop(3, made.id)).caption, 'From the manager');
        assert.equal((await feedItem(3, made.id)).caption, 'From the manager');
        await refusedDelete(4, made.id);
        ok(await call(1, 'DELETE', `/api/stories/${made.id}`));
        assert.equal(await onShop(3, made.id), undefined);
        assert.equal((await fetch(made.mediaUrl)).status, 404);
    });
    await step('story: a shop owner cannot remove a staff member’s personal story', async () => {
        const made = ok(await call(2, 'POST', '/api/stories', upload({ caption: 'Personal' })), 201).story;
        await refusedDelete(1, made.id);
        assert.equal((await fetch(made.mediaUrl)).status, 200);
        ok(await call(2, 'DELETE', `/api/stories/${made.id}`));
    });
    await step('story: a customer posts a personal story the way the app sends it', async () => {
        const made = ok(await call(3, 'POST', '/api/stories', upload({ caption: 'Mine' }, PNG, 'application/octet-stream')), 201).story;
        assert.equal(made.businessProfileId, null);
        assert.equal((await feedItem(1, made.id)).caption, 'Mine');
        assert.equal(await onShop(1, made.id), undefined);
    });

    await step('story: the original local picture is no longer served after removal', async () => {
        assert.equal((await fetch(story.mediaUrl)).status, 404);
    });
    await step('story: expiration hides local media unless a highlight still uses it', async () => {
        const made = ok(await call(2, 'POST', '/api/stories', upload({ caption: 'Featured' })), 201).story;
        const highlight = await db.storyHighlight.create({
            data: { userId: 2, title: 'Featured', items: { create: { storyId: made.id, mediaUrl: made.mediaUrl } } },
        });
        await db.story.update({ where: { id: made.id }, data: { expiresAt: new Date(0) } });
        assert.equal((await fetch(made.mediaUrl, { method: 'HEAD' })).status, 200);
        await db.storyHighlight.delete({ where: { id: highlight.id } });
        assert.equal((await fetch(made.mediaUrl, { method: 'HEAD' })).status, 404);
    });
    await step('nothing tried to leave this machine', async () => assert.deepEqual(refused, []));

    console.log(`RESULT ${passed} passed, ${failed} failed`);
    return failed === 0;
}
