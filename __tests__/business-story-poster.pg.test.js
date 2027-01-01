/**
 * A business's story names the business (real PostgreSQL): the worker who
 * posted it is told to nobody else. And a story that is over takes its file
 * with it, unless something still shows it.
 */
process.env.CLOUDINARY_CLOUD_NAME = 'azm-test';
jest.mock('../services/cloudinaryService', () => ({ uploadToCloudinary: jest.fn(), deleteFromCloudinary: jest.fn(async () => {}) }));

jest.mock('../middleware/authMiddleware', () => ({ protect: (req, res, next) => {
    req.user = { id: Number(req.get('x-member')), role: 'USER' };
    next();
} }));
jest.mock('../middleware/banGuardMiddleware', () => ({ ...jest.requireActual('../middleware/banGuardMiddleware'), protectActive: (_req, _res, next) => next() }));
const express = require('express');
const request = require('supertest');
const storyRoutes = require('../routes/storyRoutes');
const storefrontRoutes = require('../routes/storefrontRoutes');
const { PrismaClient } = require('@prisma/client');
const { deleteFromCloudinary } = require('../services/cloudinaryService');
const StoryService = require('../services/storyService');
const { getBusinessStories } = require('../services/reviewStoryService');

const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;

run('business stories (real PostgreSQL)', () => {
    const TAG = 'poster-user';
    const LOGO = 'https://res.cloudinary.com/azm-test/image/upload/v1/azaman/business/logos/l.png';
    const FILE = (name) => `https://res.cloudinary.com/azm-test/image/upload/v1/azaman/stories/${name}.jpg`;
    let db;
    let svc;
    let told;
    let seq = 0;
    let worker;
    let friend;
    let shops;

    const cleanup = async () => {
        const mine = { userId: { in: (await db.user.findMany({ where: { username: { startsWith: TAG } }, select: { id: true } })).map((u) => u.id) } };
        await db.storyHighlight.deleteMany({ where: mine });
        await db.story.deleteMany({ where: mine });
        await db.businessFollower.deleteMany({ where: { customerId: mine.userId } });
        await db.businessProfile.deleteMany({ where: mine });
        await db.friendship.deleteMany({ where: { requesterId: mine.userId } });
        await db.user.deleteMany({ where: { id: mine.userId } });
    };
    const person = () => { seq += 1; return db.user.create({ data: { username: `${TAG}-${seq}`, email: `${TAG}-${seq}@example.com`, password: 'x', profilePictureUrl: FILE('face') } }); };
    const story = (over = {}) => db.story.create({ data: { userId: worker.id, mediaUrl: FILE('x'), expiresAt: new Date(Date.now() + 3_600_000), ...over } });

    beforeAll(() => { db = new PrismaClient({ datasourceUrl: process.env.TEST_DATABASE_URL }); });
    beforeEach(async () => {
        await cleanup();
        deleteFromCloudinary.mockClear();
        told = [];
        svc = new StoryService({ to: (room) => ({ emit: (event, body) => told.push({ room, event, body }) }) }, db);
        worker = await person();
        friend = await person();
        await db.friendship.create({ data: { requesterId: worker.id, addresseeId: friend.id, status: 'ACCEPTED' } });
        shops = [];
        for (let i = 0; i < 2; i += 1) {
            const owner = await person();
            shops.push(await db.businessProfile.create({ data: { userId: owner.id, bizId: `BIZ-POSTER-${owner.id}`, businessName: `Shop ${i}`, category: 'RETAIL', logoUrl: LOGO } }));
            await db.businessFollower.create({ data: { customerId: friend.id, businessProfileId: shops[i].id } });
        }
    });
    afterAll(async () => { await cleanup(); await db.$disconnect(); });

    function appForTest() {
        const app = express();
        app.use(express.json());
        app.set('prisma', db);
        app.set('storyService', svc);
        app.use('/api/stories', storyRoutes);
        app.use('/api/storefront', storefrontRoutes);
        return app;
    }

    it('shows Eat in order history without sharing another buyer’s order', async () => {
        const app = appForTest();
        const businessProfileId = shops[0].id;
        await db.businessProfile.update({ where: { id: businessProfileId }, data: { category: 'FOOD_BEVERAGE' } });
        const order = await db.businessOrder.create({ data: {
            businessProfileId, customerId: friend.id, title: 'Lunch', orderRef: 'lunch-' + friend.id, currency: 'GHS', amountGhs: '25.00',
        } });
        try {
            const get = (path, user) => request(app).get('/api/storefront/me/orders' + path).set('x-member', String(user));
            const list = await get('', friend.id);
            expect(list.status).toBe(200);
            expect(list.body.data.orders[0]).not.toHaveProperty('pickupFailedAttempts');
            expect(list.body.data.orders[0]).not.toHaveProperty('shopCourier');
            expect(list.body.data.orders[0].businessProfile.category).toBe('FOOD_BEVERAGE');
            expect((await get('/' + order.id, friend.id)).status).toBe(200);
            expect((await get('/' + order.id, worker.id)).status).toBe(404);
        } finally { await db.businessOrder.delete({ where: { id: order.id } }); }
    });

    it('reschedules once, rejects stale edits and tells only guests before cancellation removes the post', async () => {
        const app = appForTest();
        const businessProfileId = shops[0].id;
        const owner = String(shops[0].userId);
        await db.businessProfile.update({ where: { id: businessProfileId }, data: { category: 'HOSPITALITY' } });
        const at = days => new Date(Date.now() + days * 86400000).toISOString();
        const eventStartsAt = at(3), eventEndsAt = at(4);
        const row = await story({ businessProfileId, eventStartsAt, eventEndsAt, expiresAt: eventEndsAt, caption: 'Show #event' });
        const path = '/api/stories/' + row.id;
        const as = (r, who = owner) => r.set('x-member', String(who)).set('x-azaman-business', businessProfileId);
        const list = () => as(request(app).get('/api/stories/events/manage')).query({ businessProfileId });
        const change = (data, who) => as(request(app).put(path + '/schedule'), who).send({ businessProfileId, ...data });
        const going = { going: true, expectedStartsAt: eventStartsAt };
        expect((await as(request(app).put(path + '/rsvp'), friend.id).send(going)).status).toBe(200);
        // Neither the original poster nor the venue owner can silently
        // erase guests through the generic story menu, even on an old app.
        for (const who of [worker.id, owner]) {
            const blocked = await as(request(app).delete(path), who);
            expect([blocked.status, blocked.body.code]).toEqual([409, 'EVENT_SCHEDULE_REQUIRED']);
        }
        expect(await db.stayEventRsvp.count({ where: { storyId: row.id } })).toBe(1);
        const result = await list();
        expect(result.status).toBe(200);
        expect(result.body.events).toMatchObject([{ id: row.id, attending: 1 }]);
        const edit = { expectedStartsAt: eventStartsAt, expectedEndsAt: eventEndsAt, eventStartsAt: at(5), eventEndsAt: at(6) };
        expect((await change(edit, friend.id)).status).toBe(403);
        expect((await change({ ...edit, cancel: true })).status).toBe(400);
        const results = await Promise.all([change(edit), change(edit)]);
        expect(results.map(r => r.status).sort()).toEqual([200, 409]);
        expect((await as(request(app).put(path + '/rsvp'), worker.id).send(going)).status).toBe(409);
        const next = (await list()).body.events[0];
        expect(next.attending).toBe(1);
        const cancel = { expectedStartsAt: next.eventStartsAt, expectedEndsAt: next.eventEndsAt, cancel: true };
        expect((await change(cancel)).body.cancelled).toBe(true);
        expect((await change(cancel)).status).toBe(409);
        expect((await list()).body.events).toEqual([]);
        const notices = await db.notification.findMany({ where: { userId: { in: [friend.id, worker.id] } }, orderBy: { createdAt: 'asc' } });
        expect(notices.map(n => [n.userId, n.actionPayload.type])).toEqual([[friend.id, 'EVENT_RESCHEDULED'], [friend.id, 'EVENT_CANCELLED']]);
        expect(await db.auditLog.count({ where: { targetType: 'STAY_EVENT', targetId: String(row.id), actorId: Number(owner) } })).toBe(2);
    });

    it('requires an explicit hotel-wide door grant, independent of publishing, and rechecks it on scan', async () => {
        const app = appForTest();
        const businessProfileId = shops[0].id;
        const key = 'hotel.events.admit';
        const { EmployeeService } = require('../services/businessOS/employeeService');
        const { resolveBusinessActor } = require('../services/businessActor');
        const employees = new EmployeeService(db);
        const actor = { id: shops[0].userId, permissions: ['*'] };
        const hotel = data => db.businessProfile.update({ where: { id: businessProfileId }, data });
        await hotel({ category: 'HOSPITALITY' });
        const member = await db.businessEmployee.create({
            data: { businessProfileId, userId: worker.id, role: 'MANAGER', permissions: ['marketing.publish'] },
        });
        const grant = permissions => employees.updatePermissions(member.id, businessProfileId, permissions, { actor });
        const update = data => db.businessEmployee.update({ where: { id: member.id }, data });
        const profile = () => resolveBusinessActor(db, {
            user: { id: worker.id }, headers: { 'x-azaman-business': businessProfileId },
        }, { forStaffProfile: true });
        const eventStartsAt = new Date(Date.now() - 60000).toISOString();
        const eventEndsAt = new Date(Date.now() + 3600000).toISOString();
        const live = await story({ businessProfileId, eventStartsAt, eventEndsAt, expiresAt: eventEndsAt });
        await db.stayEventRsvp.create({ data: { storyId: live.id, userId: friend.id } });
        const path = '/api/stories/' + live.id;
        const base = { businessProfileId, expectedStartsAt: eventStartsAt };
        const as = r => r.set('x-member', String(worker.id)).set('x-azaman-business', businessProfileId);
        const report = () => as(request(app).get('/api/stories/events/attendance')).query({ businessProfileId });
        const schedule = () => as(request(app).get('/api/stories/events/manage')).query({ businessProfileId });
        const issue = await request(app).post(path + '/entry-pass').set('x-member', String(friend.id)).send(base);
        expect(issue.status).toBe(200);
        const scan = () => as(request(app).post(path + '/admit')).send({ ...base, pass: issue.body.pass });
        const refused = async () => {
            for (const result of [await report(), await scan()]) {
                expect(result.status).toBe(403);
                expect(result.body).toMatchObject({ success: false, code: 'EVENT_PERMISSION', requiredPermission: key });
            }
        };
        expect((await schedule()).status).toBe(200);
        await refused();
        await grant([key]);
        expect((await schedule()).status).toBe(403);
        expect((await as(request(app).put(path + '/schedule')).send({
            ...base, expectedEndsAt: eventEndsAt, cancel: true,
        })).status).toBe(403);
        expect((await profile()).permissions).toEqual([key]);
        expect((await report()).body.events).toMatchObject([{ id: live.id, attending: 1, admitted: 0 }]);
        await update({ status: 'SUSPENDED' });
        await refused();
        await update({ status: 'ACTIVE' });
        await hotel({ isSuspended: true });
        await refused();
        await hotel({ isSuspended: false, category: 'RETAIL' });
        await refused();
        await hotel({ category: 'HOSPITALITY' });

        // A legacy full-access employee can still operate the door. A role
        // restricted to one outlet cannot read the whole hotel's report.
        await update({ permissions: ['*'] });
        expect((await report()).status).toBe(200);
        const location = await db.businessLocation.create({
            data: { businessProfileId, label: 'Annex', address: 'Accra', latitude: 5.56, longitude: -0.18 },
        });
        const role = await db.businessRole.create({
            data: { businessProfileId, key: 'DOOR', label: 'Event door', permissions: [key] },
        });
        try {
            const assignment = await db.employeeRoleAssignment.create({
                data: { employeeId: member.id, businessProfileId, locationId: location.id, roleId: role.id },
            });
            const edit = data => db.employeeRoleAssignment.update({ where: { id: assignment.id }, data });
            await refused();
            expect((await profile()).permissions).not.toContain(key);
            expect((await profile()).permissions).not.toContain('*');
            await grant([key]);
            await edit({ locationId: null, revokes: [key] });
            await refused();
            await edit({ revokes: [], expiresAt: new Date(Date.now() - 1000) });
            await refused();
            await edit({ expiresAt: null });
            expect((await report()).status).toBe(200);
            await grant([]);
            await refused();
            await grant([key]);
            expect((await scan()).status).toBe(200);
            expect((await report()).body.events).toMatchObject([{ id: live.id, attending: 1, admitted: 1 }]);
            expect((await scan()).status).toBe(409);
        } finally {
            await db.employeeRoleAssignment.deleteMany({ where: { roleId: role.id } });
            await db.businessRole.delete({ where: { id: role.id } });
        }
    });

    it('rotates private passes and records only one admission across concurrent scanners', async () => {
        const app = appForTest();
        const businessProfileId = shops[0].id;
        const owner = shops[0].userId;
        await db.businessProfile.updateMany({ where: { id: { in: shops.map(s => s.id) } }, data: { category: 'HOSPITALITY' } });
        const eventStartsAt = new Date(Date.now() - 60000).toISOString();
        const eventEndsAt = new Date(Date.now() + 3600000).toISOString();
        const fixture = { businessProfileId, eventStartsAt, eventEndsAt, expiresAt: eventEndsAt, caption: 'Jazz #event' };
        const first = await story({ ...fixture, eventLocation: 'Garden terrace' });
        const second = await story({ ...fixture, eventLocation: 'Main hall' });
        const upcoming = await story({ ...fixture, eventStartsAt: new Date(Date.now() + 300000) });
        const where = { storyId: first.id, userId: friend.id };
        await db.stayEventRsvp.createMany({ data: [where, { ...where, userId: worker.id }, { ...where, storyId: upcoming.id }] });
        const base = { businessProfileId, expectedStartsAt: eventStartsAt };
        const post = (id, action, member, data, header = businessProfileId) =>
            request(app).post('/api/stories/' + id + '/' + action)
                .set('x-member', String(member)).set('x-azaman-business', header).send(data);
        const issue = () => post(first.id, 'entry-pass', friend.id, base);
        const scan = (pass, actor = owner) => post(first.id, 'admit', actor, { ...base, pass });
        const report = (actor = owner) => request(app).get('/api/stories/events/attendance')
            .set('x-member', String(actor)).set('x-azaman-business', businessProfileId).query({ businessProfileId });
        expect((await post(first.id, 'entry-pass', owner, { ...base, userId: friend.id })).status).toBe(403);
        expect((await post(upcoming.id, 'entry-pass', friend.id, {
            ...base, expectedStartsAt: upcoming.eventStartsAt.toISOString(),
        })).status).toBe(409);
        expect((await post(first.id, 'entry-pass', friend.id, { ...base, businessProfileId: shops[1].id })).status).toBe(409);
        const prior = await issue();
        expect(prior.headers['cache-control']).toContain('no-store');
        expect(prior.body.pass).toMatch(/^AZEVENT1\.[A-Za-z0-9_-]{43}$/);
        expect(Date.parse(prior.body.expiresAt) - Date.parse(prior.body.issuedAt)).toBe(120000);
        expect(Date.parse(prior.body.expiresAt)).toBeLessThanOrEqual(Date.now() + 120000);
        const stored = await db.stayEventRsvp.findFirst({ where });
        expect(stored.entryDigest).not.toBe(prior.body.pass);
        await db.stayEventRsvp.updateMany({ where, data: { entryExpiresAt: new Date(Date.now() - 1000) } });
        expect((await scan(prior.body.pass)).status).toBe(409);
        const replaced = await issue();
        const { pass } = (await issue()).body;
        expect((await scan(replaced.body.pass)).status).toBe(409);
        expect((await scan(pass, friend.id)).status).toBe(403);
        expect((await report(friend.id)).status).toBe(403);
        expect((await post(first.id, 'admit', owner, { ...base, pass }, shops[1].id)).status).toBe(403);
        expect((await post(first.id, 'admit', shops[1].userId, {
            ...base, businessProfileId: shops[1].id, pass,
        }, shops[1].id)).status).toBe(409);
        const liveReport = await report();
        expect(liveReport.status).toBe(200);
        expect(liveReport.body.events).toMatchObject([
            { id: second.id, eventLocation: 'Main hall', admitted: 0 },
            { id: first.id, eventLocation: 'Garden terrace', admitted: 0 },
        ]);
        // A scan at the other room leaves the pass valid at the correct door.
        const wrongDoor = await post(second.id, 'admit', owner, { ...base, pass });
        expect(wrongDoor.status).toBe(409);
        expect(wrongDoor.body.code).toBe('ENTRY_INVALID');
        await db.story.update({ where: { id: first.id }, data: { hiddenAt: new Date() } });
        expect((await scan(pass)).status).toBe(409);
        await db.story.update({ where: { id: first.id }, data: { hiddenAt: null } });
        const pair = await Promise.all([scan(pass), scan(pass)]);
        expect(pair.map(r => r.status).sort()).toEqual([200, 409]);
        expect(pair.find(r => r.status === 200).body).toEqual({
            success: true, storyId: String(first.id), businessProfileId, eventStartsAt, admittedAt: expect.any(String),
        });
        expect((await issue()).body).toMatchObject({ admittedAt: expect.any(String) });
        expect((await issue()).body).not.toHaveProperty('pass');
        expect(await db.stayEventRsvp.findFirst({ where })).toMatchObject({
            admittedAt: expect.any(Date), entryDigest: null, entryExpiresAt: null,
        });
        expect((await report()).body.events).toEqual([second, first].map(row => ({
            id: row.id, businessProfileId, eventStartsAt, eventEndsAt, caption: fixture.caption, eventLocation: row.eventLocation,
            attending: row === first ? 2 : 0, admitted: row === first ? 1 : 0,
        })));
        const remaining = await post(first.id, 'entry-pass', worker.id, base);
        const ended = new Date(Date.now() - 1000);
        await db.story.updateMany({ where: { id: { in: [first.id, second.id] } }, data: { expiresAt: ended, eventEndsAt: ended } });
        expect((await scan(remaining.body.pass)).status).toBe(409);
        await svc.expireOldStories();
        await svc.expireOldStories();
        expect(await db.stayEventRsvp.count({ where: { storyId: first.id } })).toBe(0);
        const history = (await report()).body.events;
        expect(history).toHaveLength(2);
        expect(history).toEqual(expect.arrayContaining([
            expect.objectContaining({ id: first.id, eventLocation: 'Garden terrace', attending: 2, admitted: 1 }),
            expect.objectContaining({ id: second.id, eventLocation: 'Main hall', attending: 0, admitted: 0 }),
        ]));
        expect(JSON.stringify(history)).not.toMatch(/userId|entryDigest|AZEVENT1|username/);
    });

    it('reads attendance archived before room names without exposing extra audit fields', async () => {
        const app = appForTest();
        const businessProfileId = shops[0].id;
        await db.businessProfile.update({ where: { id: businessProfileId }, data: { category: 'HOSPITALITY' } });
        const old = {
            id: 17, businessProfileId, caption: 'Jazz #event', attending: 2, admitted: 1,
            eventStartsAt: new Date(Date.now() - 7200000).toISOString(),
            eventEndsAt: new Date(Date.now() - 3600000).toISOString(),
        };
        const row = await db.auditLog.create({ data: {
            action: 'STAY_EVENT_ENDED', targetType: 'STAY_EVENT_ATTENDANCE', targetId: businessProfileId,
            metadata: { ...old, userId: friend.id },
        } });
        try {
            const result = await request(app).get('/api/stories/events/attendance')
                .set('x-member', String(shops[0].userId)).set('x-azaman-business', businessProfileId)
                .query({ businessProfileId });
            expect(result.status).toBe(200);
            expect(result.body.events).toEqual([{ ...old, eventLocation: null }]);
        } finally {
            await db.auditLog.delete({ where: { id: row.id } });
        }
    });

    it('ranks public live events first, then independent likes with no identities or extra places', async () => {
        const app = appForTest();
        const discover = user => request(app).get('/api/stories/events/discovery').set('x-member', String(user));
        const vote = (row, liked, user = friend.id, start = row.eventStartsAt) =>
            request(app).put('/api/stories/' + row.id + '/like').set('x-member', String(user))
                .send({ liked, userId: worker.id, expectedStartsAt: start.toISOString() });
        const now = Date.now();
        const time = offset => new Date(now + offset * 60000);
        const post = (hotel, start, end = 60, extra = {}) => story({
            businessProfileId: hotel.id, eventStartsAt: time(start), eventEndsAt: time(end),
            expiresAt: time(end), caption: 'Show #event', ...extra,
        });
        const a = await post(shops[0], 5);
        expect((await vote(a, true)).status).toBe(404);
        await db.businessProfile.updateMany({ where: { id: { in: shops.map(s => s.id) } }, data: { category: 'HOSPITALITY' } });
        const b = await post(shops[1], 10);
        await db.stayEventRsvp.create({ data: { storyId: a.id, userId: friend.id } });
        const mine = await discover(friend.id);
        expect(mine.headers['cache-control']).toMatch(/private, no-store/);
        expect(mine.body.events.map(e => e.story.id)).toEqual([a.id, b.id]);
        expect(mine.body.events[0].story.likeCount).toBe(0);
        for (const bad of [await post(shops[0], -10, -5), await post(shops[0], 8, 60, { hiddenAt: time(-1) }),
            await post(shops[0], 8, 60, { audience: 'SELECTED' }), await story({ businessProfileId: shops[0].id })]) {
            expect((await vote(bad, true, friend.id, time(8))).status).toBe(404);
        }
        expect((await vote(b, 'yes')).status).toBe(400);
        expect((await vote(b, true, friend.id, time(12))).status).toBe(409);
        const writes = await Promise.all([vote(b, true), vote(b, true)]);
        for (const res of writes) {
            expect(res.body).toEqual({ success: true, storyId: String(b.id), liked: true, likeCount: 1 });
        }
        const other = (await discover(worker.id)).body.events;
        expect(other.map(e => e.story.id)).toEqual([b.id, a.id]);
        expect(other[0].story).toMatchObject({ likeCount: 1, liked: false });
        expect(JSON.stringify(other)).not.toMatch(/userId|eventLikes|eventRsvps|_count|email/);
        const [poster] = await getBusinessStories(db, { businessProfileId: shops[1].bizId, viewerId: friend.id });
        expect(poster).toMatchObject({ liked: true, likeCount: 1 });
        expect((await vote(b, true, worker.id)).body.likeCount).toBe(2);
        const live = await post(shops[0], -5);
        expect((await discover(friend.id)).body.events.map(e => e.story.id)).toEqual([live.id, b.id]);
        expect((await vote(live, true)).body.liked).toBe(true);
        expect((await vote(b, false)).body.likeCount).toBe(1);
        expect((await vote(b, false)).body.likeCount).toBe(1);
        expect(await db.stayEventRsvp.count({ where: { storyId: b.id } })).toBe(0);
        for (const data of [{ isPubliclyDiscoverable: false }, { isPausedByOwner: true }, { isSuspended: true }, { isTesting: true }]) {
            await db.businessProfile.update({ where: { id: shops[0].id }, data });
            expect((await vote(live, true)).status).toBe(404);
            expect((await discover(friend.id)).body.events.map(e => e.story.id)).toEqual([b.id]);
            await db.businessProfile.update({ where: { id: shops[0].id }, data: {
                isPubliclyDiscoverable: true, isPausedByOwner: false, isSuspended: false, isTesting: false,
            } });
        }
        await db.story.delete({ where: { id: live.id } });
        expect(await db.stayEventLike.count({ where: { storyId: live.id } })).toBe(0);
    });

    it('reserves the last place once and releases it without exposing attendee identities', async () => {
        const { respond } = require('../services/stayEventRsvp');
        const { forPost } = require('../services/stayEventDates');
        const linkedBizId = shops[0].id;
        await db.businessProfile.update({ where: { id: linkedBizId }, data: { category: 'HOSPITALITY' } });
        const input = { linkedBizId, file: {} };
        const body = { caption: 'Jazz #event', eventStartsAt: new Date(Date.now() + 60000).toISOString(),
            eventEndsAt: new Date(Date.now() + 3600000).toISOString() };
        for (const eventCapacity of [0, '01', '1.5', [], false, 100001]) {
            await expect(forPost(db, { ...body, eventCapacity }, input)).rejects.toMatchObject({ code: 'EVENT_CAPACITY' });
        }
        const event = await forPost(db, { ...body, eventCapacity: '1' }, input);
        const { id } = await svc.create({ authorId: worker.id, mediaUrl: FILE('show'), caption: body.caption, linkedBizId, event });
        const ids = [friend.id, (await person()).id];
        const peer = new PrismaClient({ datasourceUrl: process.env.TEST_DATABASE_URL });
        try {
            const results = await Promise.allSettled(ids.map((userId, i) => respond(i ? peer : db, id, userId, { going: true })));
            const winner = results.findIndex(r => r.status === 'fulfilled');
            expect(winner).toBeGreaterThanOrEqual(0);
            expect(results[1 - winner].reason).toMatchObject({ status: 409, code: 'EVENT_FULL' });
            expect(await respond(db, id, ids[winner], { going: true })).toEqual({
                storyId: String(id), capacity: 1, attending: 1, going: true,
            });
            expect(await respond(peer, id, ids[1 - winner])).toMatchObject({ attending: 1, going: false });
            for (let i = 0; i < 2; i++) {
                expect(await respond(db, id, ids[winner], { going: false })).toMatchObject({ attending: 0, going: false });
            }
            expect(await respond(peer, id, ids[1 - winner], { going: true })).toMatchObject({ attending: 1 });
            await db.story.update({ where: { id }, data: { eventStartsAt: new Date(Date.now() - 5000) } });
            await expect(respond(db, id, ids[winner], { going: true })).rejects.toMatchObject({ code: 'RSVP_CLOSED' });
            await db.story.update({ where: { id }, data: { hiddenAt: new Date() } });
            await expect(respond(db, id, ids[winner])).rejects.toMatchObject({ status: 404 });
            await db.story.delete({ where: { id } });
            expect(await db.stayEventRsvp.count({ where: { storyId: id } })).toBe(0);
        } finally { await peer.$disconnect(); }
    });

    it('requires a fresh poster to join or withdraw after an end-only reschedule', async () => {
        const businessProfileId = shops[0].id;
        await db.businessProfile.update({ where: { id: businessProfileId }, data: { category: 'HOSPITALITY' } });
        const eventStartsAt = new Date(Date.now() + 3600000);
        const end = new Date(+eventStartsAt + 3600000);
        const { id } = await story({ businessProfileId, eventStartsAt, eventEndsAt: end, expiresAt: end });
        const app = appForTest();
        const respond = (going, expectedEndsAt) => request(app).put('/api/stories/' + id + '/rsvp')
            .set('x-member', String(friend.id)).send({ going, expectedStartsAt: eventStartsAt.toISOString(), expectedEndsAt });
        const old = end.toISOString();
        const revised = new Date(+end + 600000);
        await db.story.update({ where: { id }, data: { eventEndsAt: revised, expiresAt: revised } });
        for (const stale of [old, null, 'not a date']) {
            const response = await respond(true, stale);
            expect(response.status).toBe(409);
            expect(response.body.code).toBe('EVENT_CHANGED');
        }
        expect(await db.stayEventRsvp.count({ where: { storyId: id } })).toBe(0);
        expect((await respond(true, revised.toISOString())).body).toMatchObject({ going: true, attending: 1 });
        expect((await respond(false, old)).body.code).toBe('EVENT_CHANGED');
        expect(await db.stayEventRsvp.count({ where: { storyId: id } })).toBe(1);
        expect((await respond(false, revised.toISOString())).body).toMatchObject({ going: false, attending: 0 });
    });

    it('rejects non-events and non-boolean responses', async () => {
        const { respond } = require('../services/stayEventRsvp');
        const { id } = await story();
        await expect(respond(db, id, friend.id, { going: 'false' })).rejects.toMatchObject({ status: 400 });
        await expect(respond(db, id, friend.id, { going: true })).rejects.toMatchObject({ status: 404 });
    });

    it('keeps a scheduled hotel event visible to followers through its end and respects moderation', async () => {
        const { forPost } = require('../services/stayEventDates');
        const linkedBizId = shops[0].id;
        const input = { linkedBizId, file: {} };
        const at = days => new Date(Date.now() + days * 86400000).toISOString();
        const body = { caption: 'Jazz #event', eventStartsAt: at(7), eventEndsAt: at(8) };
        expect(await forPost(db, {}, input)).toBeNull();
        await expect(forPost(db, body, input)).rejects.toMatchObject({ code: 'EVENT_HOTEL' });
        await db.businessProfile.update({ where: { id: linkedBizId }, data: { category: 'HOSPITALITY' } });
        for (const patch of [{ eventEndsAt: at(6) }, { eventStartsAt: at(-1) }, { eventEndsAt: at(366) },
            { eventStartsAt: '2027-02-30T12:00:00Z' }, { eventEndsAt: null }, { caption: '#events' }]) {
            await expect(forPost(db, { ...body, ...patch }, input)).rejects.toMatchObject({ status: 400 });
        }
        await expect(forPost(db, body, { ...input, offers: [{}] })).rejects.toMatchObject({ code: 'EVENT_FORMAT' });
        expect(await forPost(db, body, input)).not.toHaveProperty('eventLocation');
        await expect(forPost(db, { caption: '#event', eventLocation: 'Lobby' }, input)).rejects.toMatchObject({ code: 'EVENT_FORMAT' });
        for (const eventLocation of [null, 2, ['Lobby'], '   ', 'a'.repeat(121), 'Hall\nWest', 'Lobby\r', 'A\u2028B']) {
            await expect(forPost(db, { ...body, eventLocation }, input)).rejects.toMatchObject({ code: 'EVENT_LOCATION' });
        }
        const venue = 'Accra '.padEnd(120, 'A');
        const event = await forPost(db, { ...body, eventLocation: '  ' + venue + '  ' }, input);
        expect(event.eventLocation).toBe(venue);
        const row = await svc.create({ authorId: worker.id, mediaUrl: FILE('event'), caption: body.caption, linkedBizId, event });
        const load = () => getBusinessStories(db, { businessProfileId: linkedBizId, viewerId: friend.id });
        expect(await load()).toEqual([expect.objectContaining({ ...event, expiresAt: event.eventEndsAt })]);
        const byCode = code => getBusinessStories(db, { businessProfileId: code, viewerId: friend.id });
        expect(await byCode(shops[0].bizId)).toEqual(await load());
        expect(await byCode(shops[1].bizId)).toEqual([]);
        const feed = await svc.getFeed(friend.id);
        expect(feed.some(g => g.stories.some(s => s.id === row.id))).toBe(true);
        expect(feed.flatMap(g => g.stories).find(s => s.id === row.id)).toMatchObject(event);
        await db.story.update({ where: { id: row.id }, data: { hiddenAt: new Date() } });
        expect(await load()).toEqual([]);
    });

    it('the feed shows each shop by itself and the friend\'s own story apart, and names no worker', async () => {
        const [a, b, own] = [await story({ businessProfileId: shops[0].id }), await story({ businessProfileId: shops[1].id }), await story()];
        const groups = await svc.getFeed(friend.id);
        const of = (id) => groups.find((g) => g.stories.some((s) => s.id === id));
        for (const [posted, shop] of [[a, shops[0]], [b, shops[1]]]) {
            const group = of(posted.id);
            expect(group.stories).toHaveLength(1);
            expect(group.author).toEqual({ id: null, username: shop.businessName, profilePictureUrl: LOGO });
            expect([group.isBusiness, group.business.id]).toEqual([true, shop.id]);
            expect(JSON.stringify(group)).not.toContain(worker.username);
            // The installed app needs a whole number here, and offers nothing about a person below 1.
            expect(Number.isInteger(group.authorId) && group.authorId < 0).toBe(true);
        }
        expect(of(a.id).authorId).not.toBe(of(b.id).authorId);
        expect(of(own.id)).toMatchObject({ authorId: worker.id, author: { username: worker.username }, isBusiness: false });
    });

    it('the worker still finds what they posted among their own, where they can delete it', async () => {
        const posted = await story({ businessProfileId: shops[0].id });
        expect((await svc.getFeed(worker.id))[0]).toMatchObject({ authorId: worker.id, stories: [{ id: posted.id }] });
    });

    it('the shop\'s own page names the shop, and the worker only to that worker', async () => {
        await story({ businessProfileId: shops[0].id });
        const [seen] = await getBusinessStories(db, { businessProfileId: shops[0].id, viewerId: friend.id });
        expect([seen.userId, seen.user]).toEqual([null, { id: null, username: 'Shop 0', profilePictureUrl: LOGO }]);
        expect((await getBusinessStories(db, { businessProfileId: shops[0].id, viewerId: worker.id }))[0].userId).toBe(worker.id);
    });

    it('neither a new nor a deleted shop story tells who posted it', async () => {
        const posted = await svc.create({ authorId: worker.id, mediaUrl: FILE('n'), linkedBizId: shops[0].id });
        await svc.remove(posted.id, worker.id);
        const others = told.filter((t) => t.room !== `user_${worker.id}`);
        expect(others.map((t) => t.event)).toEqual(expect.arrayContaining(['new_story', 'story_deleted']));
        expect(others.filter((t) => t.body.authorId !== null)).toEqual([]);
        const own = await svc.create({ authorId: worker.id, mediaUrl: FILE('n') });
        expect(told.at(-1).body).toMatchObject({ storyId: own.id, authorId: worker.id });
    });

    it('stories that are over go with their files; what a highlight or a live story still shows stays', async () => {
        const over = { expiresAt: new Date(Date.now() - 1000) };
        await story({ ...over, mediaUrl: FILE('gone') });
        await story({ ...over, mediaUrl: FILE('again') });
        await story({ mediaUrl: FILE('again') });
        const kept = await story({ ...over, mediaUrl: FILE('kept') });
        await db.storyHighlight.create({ data: { userId: worker.id, title: 'Kept', items: { create: [{ storyId: kept.id, mediaUrl: kept.mediaUrl }] } } });
        await story({ ...over, mediaUrl: LOGO }); // a logo belongs to the shop, not to the story
        const live = await story();
        expect((await svc.expireOldStories()).count).toBeGreaterThanOrEqual(4);
        expect(deleteFromCloudinary.mock.calls.map(([id]) => id)).toEqual(['azaman/stories/gone']);
        expect((await db.story.findMany({ where: { userId: worker.id }, orderBy: { id: 'asc' } })).map((s) => s.mediaUrl)).toEqual([FILE('again'), live.mediaUrl]);
    });
});
