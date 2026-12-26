// =============================================================================
// The Admin and Dev badges, without a database (every query is checked against
// the Prisma schema). The same badges through the real routes on PostgreSQL are
// in team-badges.pg.test.js.
//
//   • A badge asks only about active, undeleted accounts, in one query for any
//     number of people, and a failed lookup shows no badge instead of failing.
//   • The badge grants nothing: no permission check reads it.
//   • Only an admin who may change roles reaches the Azaman team routes.
//   • A business chat carries no badge.
// =============================================================================

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../middleware/authMiddleware', () => ({
    protect: (req, _res, next) => { req.user = { id: 1, username: 'ama' }; require('./helpers/adminProof').proved(req); next(); },
    adminOnly: (_req, _res, next) => next(),
}));

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const express = require('express');
const request = require('supertest');
const { schemaCheckedPrisma } = require('./helpers/schemaCheckedPrisma');
const { teamBadgesFor, teamBadgeOf, addTeamBadges } = require('../services/teamBadgeService');

const holders = (...rows) => jest.fn(async () => rows);

describe('who has a badge', () => {
    test('one query for everyone, about active accounts only', async () => {
        const findMany = holders({ id: 2, role: 'ADMIN' }, { id: 3, role: 'USER' }, { id: 4, role: 'VENDOR' });
        const badges = await teamBadgesFor(schemaCheckedPrisma({ user: { findMany } }), [2, 3, 4, 5, 3, null, undefined, 'x']);
        expect([...badges]).toEqual([[2, 'ADMIN'], [3, 'DEV'], [4, 'DEV']]);
        expect(findMany).toHaveBeenCalledTimes(1);
        expect(findMany).toHaveBeenCalledWith({
            where: {
                id: { in: [2, 3, 4, 5] }, isDeleted: false, banStatus: 'ACTIVE',
                OR: [{ role: 'ADMIN' }, { azamanTeamRoles: { some: { role: 'DEV' } } }],
            },
            select: { id: true, role: true },
        });
    });

    test('nobody to ask about: no query', async () => {
        const findMany = holders();
        const db = schemaCheckedPrisma({ user: { findMany } });
        expect((await teamBadgesFor(db, [])).size).toBe(0);
        await addTeamBadges(db, [null, undefined]);
        expect(findMany).not.toHaveBeenCalled();
    });

    test('people get teamBadge and nothing else; a message without a sender is passed over', async () => {
        const people = [{ id: 2, username: 'esi' }, null, { id: 9, username: 'kofi' }];
        await addTeamBadges(schemaCheckedPrisma({ user: { findMany: holders({ id: 2, role: 'ADMIN' }) } }), people);
        expect(people).toEqual([{ id: 2, username: 'esi', teamBadge: 'ADMIN' }, null, { id: 9, username: 'kofi', teamBadge: null }]);
    });

    test('a failed lookup, such as a database without the table, shows no badge', async () => {
        const db = schemaCheckedPrisma({ user: { findMany: async () => { throw Object.assign(new Error('no table'), { code: 'P2021' }); } } });
        expect(await teamBadgeOf(db, 2)).toBeNull();
        const person = { id: 2 };
        await addTeamBadges(db, [person]);
        expect(person).toEqual({ id: 2, teamBadge: null });
    });
});

describe('the badge is decoration', () => {
    const files = (dir) => fs.readdirSync(path.join(__dirname, '..', dir), { withFileTypes: true })
        .flatMap((e) => (e.isDirectory() ? files(`${dir}/${e.name}`) : [`${dir}/${e.name}`])).filter((f) => f.endsWith('.js'));
    const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');

    test('nothing that decides rights reads it', () => {
        const deciders = [
            ...files('middleware'), 'src/sockets/socketAuth.js', 'controllers/authController.js',
            'controllers/adminRbacController.js', 'controllers/adminRoleAdminController.js',
        ];
        expect(deciders.length).toBeGreaterThan(10);
        expect(deciders.filter((f) => /teamBadge|azamanTeam/i.test(read(f)))).toEqual([]);
    });

    test('only its own service gives it', () => {
        const all = ['controllers', 'services', 'routes', 'src', 'workers', 'repositories'].flatMap(files);
        expect(all.filter((f) => /azamanTeamRole\s*\.\s*(create|upsert|update|delete)/.test(read(f)))).toEqual(['services/azamanTeamService.js']);
    });
});

describe('the staff routes', () => {
    const staffApp = (role) => {
        const writes = [];
        const db = schemaCheckedPrisma({
            user: { findUnique: async () => ({ id: 1, role: 'ADMIN', isDeleted: false, banStatus: 'ACTIVE' }) },
            adminRoleAssignment: { findUnique: async () => (role ? { userId: 1, role } : null) },
            azamanTeamRole: {
                findMany: async () => [],
                create: async () => { writes.push('create'); return {}; },
                deleteMany: async () => { writes.push('delete'); return { count: 0 }; },
            },
        });
        const app = express();
        app.use(express.json());
        app.set('prisma', db);
        app.use('/api/admin', require('../routes/adminRoutes'));
        return { app, writes };
    };

    test.each(['SUPPORT_ADMIN', 'FINANCE_ADMIN', 'COMPLIANCE_ADMIN', 'READ_ONLY_ADMIN'])('%s may not list, find, give or remove', async (role) => {
        const { app, writes } = staffApp(role);
        for (const [method, url] of [['get', ''], ['post', '/find'], ['post', '/roles'], ['delete', '/2/roles/DEV']]) {
            const res = await request(app)[method](`/api/admin/team${url}`).send({ azamanId: 'AZM-000000002', role: 'DEV' });
            expect([method, url, res.status, res.body.requiredPermissions]).toEqual([method, url, 403, ['users.role_change']]);
        }
        expect(writes).toEqual([]);
    });

    test.each(['SUPER_ADMIN', null])('an admin who may change roles (%s) may list', async (role) => {
        const res = await request(staffApp(role).app).get('/api/admin/team');
        expect([res.status, res.body]).toEqual([200, { success: true, members: [], admins: [] }]);
    });

    test.each([
        [{}, 'PERSON_REQUIRED'], [{ email: 'a@b.test', azamanId: 'AZM-000000002' }, 'PERSON_REQUIRED'],
        [{ email: 'not an email' }, 'INVALID_EMAIL'], [{ email: { contains: '@' } }, 'INVALID_EMAIL'],
        [{ azamanId: 'AZM-12' }, 'INVALID_AZAMAN_ID'],
    ])('%j is refused with %s', async (body, code) => {
        const { app, writes } = staffApp('SUPER_ADMIN');
        for (const url of ['/find', '/roles']) {
            const res = await request(app).post(`/api/admin/team${url}`).send({ ...body, role: 'DEV' });
            expect([res.status, res.body.code]).toEqual([400, code]);
        }
        expect(writes).toEqual([]);
    });

    test.each([undefined, 'ADMIN', 'SUPPORT', 'dev', { not: 'DEV' }])('%j is not a role that can be given or removed', async (role) => {
        const { app, writes } = staffApp('SUPER_ADMIN');
        const give = await request(app).post('/api/admin/team/roles').send({ azamanId: 'AZM-000000002', role });
        const remove = await request(app).delete(`/api/admin/team/2/roles/${role}`);
        expect([give, remove].map((r) => [r.status, r.body.code])).toEqual(Array(2).fill([400, 'INVALID_TEAM_ROLE']));
        expect(writes).toEqual([]);
    });
});

describe('a business chat shows the business, not its staff', () => {
    const history = async (type) => {
        const app = express();
        app.set('prisma', schemaCheckedPrisma({
            conversation: { findUnique: async () => ({ id: 'c', type, participants: [{ id: 1, username: 'ama' }, { id: 2, username: 'esi' }] }) },
            message: {
                findMany: async () => [{ id: 'm', conversationId: 'c', senderId: 2, content: 'hi', messageType: 'TEXT', sender: { id: 2, username: 'esi' } }],
                count: async () => 1,
            },
            user: { findMany: holders({ id: 2, role: 'ADMIN' }) },
        }));
        app.use('/api/conversations', require('../routes/conversationRoutes'));
        return (await request(app).get('/api/conversations/c/messages')).body.data[0];
    };
    test.each([['PERSONAL', 'ADMIN'], ['BUSINESS', null]])('%s conversation: %s', async (type, badge) => {
        expect(await history(type)).toMatchObject({ senderName: 'esi', senderTeamBadge: badge });
    });

    const ticketSender = async (friendshipId) => {
        const app = express();
        app.set('prisma', schemaCheckedPrisma({
            ticket: { findUnique: async () => ({ id: 't', creatorId: 1, counterpartyId: 2, friendshipId }) },
            ticketMessage: { findMany: async () => [{ id: 'm', senderId: 2, sender: { id: 2, username: 'esi' } }] },
            user: { findMany: holders({ id: 2, role: 'ADMIN' }) },
        }));
        app.get('/:id', (req, _res, next) => { req.user = { id: 1 }; next(); }, require('../controllers/ticketController').getTicket);
        return (await request(app).get('/t')).body.messages[0].sender;
    };
    test('a ticket between friends has badges; one with a business does not', async () => {
        expect(await ticketSender('f-1')).toEqual({ id: 2, username: 'esi', teamBadge: 'ADMIN' });
        expect(await ticketSender(null)).toEqual({ id: 2, username: 'esi' });
    });
});

describe('the migration on a PostgreSQL engine (PGlite, in memory)', () => {
    let seen;
    let carried;
    beforeAll(() => {
        const out = execFileSync(process.execPath, [path.join(__dirname, '../test-support/azaman-team-pglite-run.js')], { encoding: 'utf8', timeout: 60000 });
        const answer = (word) => JSON.parse(out.split('\n').find((l) => l.startsWith(`${word} `)).slice(word.length + 1));
        seen = answer('RESULT');
        carried = answer('CARRIED');
    }, 90000);

    test('several roles a person, each once, kept without its giver, gone with its holder; nobody else is touched', () => {
        expect(seen.columns).toEqual([{ name: 'userId', nullable: 'NO' }, { name: 'role', nullable: 'NO' }, { name: 'givenById', nullable: 'YES' }, { name: 'givenAt', nullable: 'NO' }]);
        expect(seen.given).toEqual({ first: 'accepted', again: '23505', nobody: '23503', unknownRole: '22P02', other: 'accepted', secondRole: 'accepted' });
        expect(seen.afterPersonDeleted).toEqual([{ userId: 3, role: 'DEV', givenById: null }, { userId: 3, role: 'LATER', givenById: 1 }]);
        expect(seen.usersKept).toBe(2);
    });

    test('developers kept in the table it replaces are carried over, with who gave the badge and when', () => {
        expect(carried).toEqual([
            { userId: 2, role: 'DEV', givenById: 1, at: '07:00' },
            { userId: 3, role: 'DEV', givenById: null, at: '08:00' },
        ]);
    });
});
